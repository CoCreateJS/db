import test from 'node:test'
import assert from 'node:assert/strict'
import { exportResources } from '../src/server/persistence/export.js'
import { importResources } from '../src/server/persistence/import.js'
import { visitResources } from '../src/server/persistence/transfer.js'
import { hasListResult } from '../src/server/persistence/storage.js'

const request = { organizationId: 'org' }
const list = async ({ kind }) => kind === 'leaf' ? ['leaf-1'] : []
const read = async resource => resource.kind === 'sprouts' ? { seeds: { storage: {} } } :
    resource.kind === 'sprout' ? { indexes: [] } : resource.kind === 'leaf' ? { name: 'value' } : undefined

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
        execute: async resource => resource.kind === 'sprouts' ? JSON.stringify({ seeds: { storage: {} } }) :
            resource.kind === 'sprout' ? JSON.stringify({ indexes: [] }) : JSON.stringify({ uuid: resource.uuid, name: 'value' }),
        write: async resource => { writes.push(resource) }
    })
    assert.deepEqual(writes.map(resource => resource.kind), ['sprouts', 'sprout', 'leaf'])
    assert.equal(result.count, 3)
    assert.ok(writes.every(resource => resource.operation === 'write'))
    assert.equal(JSON.parse(writes.at(-1).data).uuid, 'leaf-1')
})

test('import preserves native identities and stops on rejected writes', async () => {
    const writes = []
    const adapters = {
        list,
        read: async resource => resource.kind === 'sprouts' ? { seeds: { storage: {} } } :
            resource.kind === 'sprout' ? { indexes: [] } : { uuid: resource.uuid, name: 'value' },
        execute: async resource => { writes.push(resource); return { accepted: true } }
    }
    assert.equal((await importResources(request, adapters)).count, 3)
    assert.deepEqual(writes.map(resource => resource.kind), ['sprouts', 'sprout', 'leaf'])
    await assert.rejects(importResources(request, { ...adapters, execute: async () => ({ accepted: false }) }), /Import write failed/)
})

test('whole DB traversal consumes provider pages without buffering inventories and caps transfers at four', async () => {
    const organizations = ['org-a', 'org-b', 'org-c']
    const ids = { leaf: Array.from({ length: 300 }, (_, i) => `leaf-${i}`) }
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
    }, read)
    assert.equal(count, 3 * (1 + 1 + 300))
    assert.equal(peak, 4)
    assert.ok(calls.some(call => call.kind === 'leaf' && call.cursor === 128))
    assert.ok(calls.every(call => call.operation === 'list' && call.limit === 128))
})

test('single-organization scope does not enumerate organizations', async () => {
    const seen = []
    await visitResources({ organizationId: 'only' }, async request => {
        seen.push(request.kind)
        return []
    }, async () => {}, read)
    assert.deepEqual(seen, ['leaf'])
})

test('transfer failures propagate after at most four in-flight resources', async () => {
    let active = 0, peak = 0, started = 0
    await assert.rejects(visitResources(request, async resource => resource.kind === 'leaf' ?
        Array.from({ length: 100 }, (_, i) => `leaf-${i}`) : [], async resource => {
        active++; started++; peak = Math.max(peak, active)
        if (resource.uuid === 'leaf-0') { active--; throw new Error('provider write failed') }
        await new Promise(resolve => setTimeout(resolve, 20))
        active--
    }, read), /provider write failed/)
    assert.ok(peak <= 4)
    assert.ok(started <= 4)
})

test('transfer concurrency preserves falsy rejection reasons', async () => {
    for (const failure of [undefined, null, 0, false]) {
        let rejected = false, reason
        try {
            await visitResources(request, async resource => resource.kind === 'leaf' ? ['leaf-0', 'leaf-1'] : [], async resource => {
                if (resource.uuid === 'leaf-0') throw failure
            }, read)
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
    await visitResources({ organizationId: 'empty-org' }, async () => [], async resource => visited.push(resource), async () => ({ seeds: {} }))
    assert.deepEqual(visited, [{ organizationId: 'empty-org', kind: 'sprouts', seed: 'empty-org', uuid: 'empty-org' }])
})

test('named Sprout transfer carries direct scopes through nested logical parents', async () => {
    const definitions = { storage: {}, database: { parent: 'storage' }, array: { parent: 'database' }, object: { parent: 'array' } }
    const names = new Map([
        ['storage-leaf', 'production'], ['database-leaf', 'app'], ['array-leaf', 'items'], ['object-leaf', 'preserved-object']
    ])
    const roles = new Map([
        ['storage-leaf', 'storage'], ['database-leaf', 'database'], ['array-leaf', 'array'], ['object-leaf', 'object']
    ])
    const scopeKind = ({ kind, seeds }) => `${kind}:${JSON.stringify(seeds)}`
    const scopes = new Map([
        ['leaf:{"storage":"storage"}', ['storage-leaf']],
        ['leaf:{"storage":"production","database":"database"}', ['database-leaf']],
        ['leaf:{"storage":"production","database":"app","array":"array"}', ['array-leaf']],
        ['leaf:{"storage":"production","database":"app","array":"items"}', ['object-leaf']]
    ])
    const visited = []
    await visitResources({ organizationId: 'org' }, async resource => scopes.get(scopeKind(resource)) ?? [],
        async resource => visited.push(resource), async resource => {
            if (resource.kind === 'sprouts') return { seeds: definitions }
            if (resource.kind === 'sprout') return { indexes: [] }
            if (resource.kind === 'leaf') return { uuid: resource.uuid, _tree: roles.get(resource.uuid), name: names.get(resource.uuid) }
        })
    const sprouts = visited.filter(resource => resource.kind === 'sprout')
    assert.deepEqual(sprouts.map(({ uuid, seeds }) => [uuid, seeds]), [
        ['org/storage/sprout.json', { storage: 'storage' }],
        ['org/production/database/sprout.json', { storage: 'production', database: 'database' }],
        ['org/production/app/array/sprout.json', { storage: 'production', database: 'app', array: 'array' }],
        ['org/production/app/items/sprout.json', { storage: 'production', database: 'app', array: 'items' }]
    ])
    const object = visited.find(resource => resource.uuid === 'object-leaf')
    assert.equal(object.seed, 'org/production/app/items/sprout.json')
    assert.equal(object.seeds.array, 'items')
})

test('structural transfer carries the exact field path and named Sprout scope', async () => {
    const field = 'profile.addresses[0].postalCode'
    const scope = { storage: 'production', database: 'app', array: 'contacts' }
    const listed = []
    const transferred = []
    await visitResources({ organizationId: 'org' }, async resource => {
        listed.push(resource)
        if (resource.kind === 'root' || resource.kind === 'branch') return [0]
        if (resource.kind !== 'leaf') return []
        if (resource.seeds.storage === 'storage') return ['storage-leaf']
        if (resource.seeds.database === 'database') return ['database-leaf']
        if (resource.seeds.array === 'array') return ['array-leaf']
        return []
    }, async resource => transferred.push(resource), async resource => resource.kind === 'sprouts' ? {
        seeds: {
            storage: {}, database: { parent: 'storage' }, array: { parent: 'database' }, object: { parent: 'array' }
        }
    } : resource.kind === 'sprout' ? { indexes: resource.seeds.array === 'contacts' ? [{ key: field }] : [] } :
        resource.kind === 'leaf' ? ({
            'storage-leaf': { _tree: 'storage', name: 'production' },
            'database-leaf': { _tree: 'database', name: 'app' },
            'array-leaf': { _tree: 'array', name: 'contacts' }
        })[resource.uuid] : undefined)

    for (const kind of ['root', 'branch']) {
        const request = listed.find(resource => resource.kind === kind)
        assert.equal(request.key, field)
        assert.deepEqual(request.seeds, scope)
        assert.equal(request.seed, 'org/production/app/contacts/sprout.json')
        const payload = transferred.find(resource => resource.kind === kind)
        assert.equal(payload.key, field)
        assert.deepEqual(payload.seeds, scope)
        assert.equal(payload.seed, request.seed)
    }
})
