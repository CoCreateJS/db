import test from 'node:test'
import assert from 'node:assert/strict'
import { exportResources } from '../src/server/persistence/export.js'
import { importResources } from '../src/server/persistence/import.js'
import { visitResources } from '../src/server/persistence/transfer.js'
import { hasListResult } from '../src/server/persistence/storage.js'

const request = { organizationId: 'org' }
async function* list({ kind }) {
    const values = { organization: ['org'], sprout: ['tree'], root: ['directory'], branch: ['b'], leaf: ['l'] }
    yield* values[kind] ?? []
}
const expected = ['sprouts', 'sprout', 'root', 'branch', 'leaf']

test('list result detection accepts arrays and non-empty provider pages', () => {
    assert.equal(hasListResult([]), false)
    assert.equal(hasListResult(['resource']), true)
    assert.equal(hasListResult({ items: [] }), false)
    assert.equal(hasListResult({ items: [], nextCursor: 0 }), true)
    assert.equal(hasListResult({ items: ['resource'] }), true)
})

test('export preserves native identities and transfers an organization sequentially by dependency group', async () => {
    const writes = []
    const result = await exportResources(request, {
        list,
        execute: async resource => JSON.stringify({ path: `${resource.organizationId}/${resource.seed}/${resource.kind}/${resource.uuid}`, uuid: resource.uuid }),
        write: async resource => { writes.push(resource) }
    })
    assert.deepEqual(writes.map(resource => resource.kind), expected)
    assert.equal(result.count, 5)
    assert.ok(writes.every(resource => resource.operation === 'write'))
    assert.equal(JSON.parse(writes.at(-1).data).path, 'org/tree/leaf/l')
})

test('import preserves native identities and stops on rejected writes', async () => {
    const writes = []
    const adapters = {
        list,
        read: async resource => JSON.stringify(resource.uuid),
        execute: async resource => { writes.push(resource); return { accepted: true } }
    }
    assert.equal((await importResources(request, adapters)).count, 5)
    assert.deepEqual(writes.map(resource => resource.kind), expected)
    await assert.rejects(importResources(request, { ...adapters, execute: async () => ({ accepted: false }) }), /Import write failed/)
})

test('whole DB traversal consumes provider pages without buffering inventories and caps transfers at four', async () => {
    const organizations = ['org-a', 'org-b', 'org-c']
    const ids = { sprout: ['tree'], root: ['root'], branch: ['branch-a', 'branch-b'], leaf: Array.from({ length: 300 }, (_, i) => `leaf-${i}`) }
    const calls = []
    async function listPages(request) {
        calls.push(request)
        const values = request.kind === 'organization' ? organizations : ids[request.kind] ?? []
        const offset = request.cursor ?? 0, items = values.slice(offset, offset + request.limit)
        return { items, ...(offset + items.length < values.length ? { nextCursor: offset + items.length } : {}) }
    }
    let active = 0, peak = 0, count = 0
    await visitResources({}, listPages, async () => {
        active++; peak = Math.max(peak, active)
        await new Promise(resolve => setTimeout(resolve, 1))
        active--; count++
    })
    assert.equal(count, 3 * (1 + 1 + 1 + 2 + 300))
    assert.equal(peak, 4)
    assert.ok(calls.some(call => call.kind === 'organization' && call.cursor === undefined))
    assert.ok(calls.some(call => call.kind === 'leaf' && call.cursor === 128))
    assert.ok(calls.every(call => call.operation === 'list' && call.limit === 128))
})

test('single-organization scope does not enumerate organizations', async () => {
    const seen = []
    await visitResources({ organizationId: 'only' }, async request => {
        seen.push(request.kind)
        return request.kind === 'sprout' ? ['tree'] : []
    }, async () => {})
    assert.deepEqual(seen, ['sprout', 'root', 'branch', 'leaf'])
})

test('transfer failures propagate after at most four in-flight resources', async () => {
    let active = 0, peak = 0, started = 0
    await assert.rejects(visitResources(request, async resource => resource.kind === 'leaf' ?
        Array.from({ length: 100 }, (_, i) => `leaf-${i}`) : resource.kind === 'sprout' ? ['tree'] : [], async resource => {
        active++; started++; peak = Math.max(peak, active)
        if (resource.uuid === 'leaf-0') { active--; throw new Error('provider write failed') }
        await new Promise(resolve => setTimeout(resolve, 20))
        active--
    }), /provider write failed/)
    assert.ok(peak <= 4)
    assert.ok(started <= 4)
})

test('transfer concurrency preserves falsy rejection reasons', async () => {
    for (const failure of [undefined, null, 0, false]) {
        let rejected = false, reason
        try {
            await visitResources(request, async resource => resource.kind === 'sprout' ? ['tree'] :
                resource.kind === 'leaf' ? ['leaf-0', 'leaf-1'] : [], async resource => {
                if (resource.uuid === 'leaf-0') throw failure
            })
        } catch (error) { rejected = true; reason = error }
        assert.equal(rejected, true)
        assert.equal(reason, failure)
    }
})

test('empty whole DB completes without transfers', async () => {
    let transfers = 0
    const result = await exportResources({}, { list: async () => [], execute: async () => { throw Error('unexpected read') }, write: async () => transfers++ })
    assert.deepEqual(result, { count: 0 })
    assert.equal(transfers, 0)
})

test('empty organization transfers its organization Sprout and no child resources', async () => {
    const visited = []
    await visitResources({ organizationId: 'empty-org' }, async request => {
        assert.equal(request.kind, 'sprout')
        return []
    }, async resource => visited.push(resource))
    assert.deepEqual(visited, [{ organizationId: 'empty-org', kind: 'sprouts', seed: 'empty-org', uuid: 'empty-org' }])
})
