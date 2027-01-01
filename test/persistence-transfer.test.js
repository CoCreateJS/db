import test from 'node:test'
import assert from 'node:assert/strict'
import { exportResources } from '../src/server/persistence/export.js'
import { importResources } from '../src/server/persistence/import.js'
import { visitResources } from '../src/server/persistence/transfer.js'
import { syncResources } from '../src/server/persistence/sync.js'
import { hasListResult } from '../src/server/persistence/storage.js'

const request = { organizationId: 'org' }
const list = async ({ kind }) => kind === 'leaf' ? ['leaf-1'] : []
const read = async resource => resource.kind === 'sprouts' ? { seeds: { storage: {} } } :
    resource.kind === 'sprout' ? { indexes: [] } : resource.kind === 'leaf' ? { name: 'value' } : undefined

function binaryTransferFixture({ missingBinary = false, rejectBinaryWrite = false } = {}) {
    const order = [], byteReads = []
    const definitions = { storage: {}, database: { parent: 'storage' }, array: { parent: 'database' }, object: { parent: 'array' } }
    const leaves = new Map([
        ['org/storage/sprout.json', ['storage-leaf']],
        ['org/tenant/database/sprout.json', ['database-leaf']],
        ['org/tenant/app/array/sprout.json', ['array-leaf']],
        ['org/tenant/app/items/sprout.json', ['object-leaf']]
    ])
    const objects = new Map([
        ['storage-leaf', { _tree: 'storage', name: 'tenant' }],
        ['database-leaf', { _tree: 'database', name: 'app' }],
        ['array-leaf', { _tree: 'array', name: 'items' }],
        ['object-leaf', { _tree: 'object', uuid: 'object-leaf', created: { on: 1 }, data: { $binary: 'binary-id' } }]
    ])
    const resourceData = resource => {
        if (resource.kind === 'sprouts') return JSON.stringify({ seeds: definitions })
        if (resource.kind === 'sprout') return JSON.stringify({ indexes: [] })
        if (resource.kind === 'leaf') return JSON.stringify({ object: objects.get(resource.uuid) })
        if (resource.kind === 'binary') return missingBinary ? undefined : Buffer.from([0, 7, 255, 9])
    }
    const adapters = {
        list: async resource => resource.kind === 'leaf' ? leaves.get(resource.seed) ?? [] : [],
        execute: async resource => {
            if (resource.bytes) byteReads.push(resource)
            if (resource.operation === 'read') return resourceData(resource)
            order.push(`${resource.operation}:${resource.kind}:${resource.uuid ?? ''}`)
            if (resource.kind === 'binary' && rejectBinaryWrite) return { accepted: false }
            return { accepted: true }
        },
        read: async resource => {
            if (resource.bytes) byteReads.push(resource)
            if (resource.kind === 'sprouts') return { seeds: definitions }
            if (resource.kind === 'sprout') return { indexes: [] }
            if (resource.kind === 'leaf') return { object: objects.get(resource.uuid) }
            if (resource.kind === 'binary') return missingBinary ? undefined : Buffer.from([0, 7, 255, 9])
        }
    }
    return { adapters, order, byteReads }
}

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

test('export transfers referenced binary bytes before the dependent Leaf and rejects missing or failed resources', async () => {
    const fixture = binaryTransferFixture()
    await exportResources(request, { ...fixture.adapters, write: async resource => {
        fixture.order.push(`write:${resource.kind}:${resource.uuid ?? ''}`)
        return { accepted: true }
    } })
    const binary = fixture.order.indexOf('write:binary:binary-id')
    const leaf = fixture.order.indexOf('write:leaf:object-leaf')
    assert.ok(binary >= 0 && leaf > binary)
    assert.equal(fixture.byteReads.length, 1)
    assert.equal(fixture.byteReads[0].bytes, true)
    const raw = await fixture.adapters.execute({ kind: 'binary', operation: 'read', bytes: true })
    assert.deepEqual([...raw], [0, 7, 255, 9])

    const missing = binaryTransferFixture({ missingBinary: true })
    await assert.rejects(exportResources(request, { ...missing.adapters, write: async () => ({ accepted: true }) }), /Export binary resource missing: binary-id/)

    const rejected = binaryTransferFixture()
    await assert.rejects(exportResources(request, { ...rejected.adapters, write: async resource => {
        rejected.order.push(`write:${resource.kind}:${resource.uuid ?? ''}`)
        if (resource.kind === 'binary') throw new Error('Export write failed: binary-id')
    } }), /Export write failed: binary-id/)
    assert.equal(rejected.order.includes('write:leaf:object-leaf'), false)
})

test('import transfers referenced binary bytes before the dependent Leaf and rejects missing or failed resources', async () => {
    const writes = [], fixture = binaryTransferFixture()
    await importResources(request, { ...fixture.adapters, execute: async resource => {
        writes.push(resource)
        return { accepted: true }
    } })
    const binary = writes.findIndex(resource => resource.kind === 'binary')
    const leaf = writes.findIndex(resource => resource.kind === 'leaf' && resource.uuid === 'object-leaf')
    assert.ok(binary >= 0 && leaf > binary)
    assert.equal(fixture.byteReads.length, 1)
    assert.equal(fixture.byteReads[0].bytes, true)
    assert.deepEqual([...writes[binary].data], [0, 7, 255, 9])

    const missing = binaryTransferFixture({ missingBinary: true })
    const missingWrites = []
    await assert.rejects(importResources(request, { ...missing.adapters, execute: async resource => {
        missingWrites.push(resource)
        return { accepted: true }
    } }), /Import binary resource missing: binary-id/)
    assert.equal(missingWrites.some(resource => resource.kind === 'leaf' && resource.uuid === 'object-leaf'), false)

    const rejectedWrites = []
    await assert.rejects(importResources(request, { ...fixture.adapters, execute: async resource => {
        rejectedWrites.push(resource)
        return resource.kind === 'binary' ? { accepted: false } : { accepted: true }
    } }), /Import write failed: binary-id/)
    assert.equal(rejectedWrites.some(resource => resource.kind === 'leaf' && resource.uuid === 'object-leaf'), false)
})

test('sync does not enumerate or reconcile opaque binaries before binary sync support', async () => {
    const seen = []
    const leavesBySeed = new Map([
        ['org/storage/sprout.json', ['storage-leaf']],
        ['org/tenant/database/sprout.json', ['database-leaf']],
        ['org/tenant/app/array/sprout.json', ['array-leaf']],
        ['org/tenant/app/items/sprout.json', ['binary-leaf']]
    ])
    const leafValues = new Map([
        ['storage-leaf', { _tree: 'storage', name: 'tenant', created: { on: 1 } }],
        ['database-leaf', { _tree: 'database', name: 'app', created: { on: 1 } }],
        ['array-leaf', { _tree: 'array', name: 'items', created: { on: 1 } }],
        ['binary-leaf', { _tree: 'object', uuid: 'binary-leaf', created: { on: 1 }, src: { $binary: 'persistent-binary-id' } }]
    ])
    const resourceData = resource => {
        seen.push(`${resource.operation}:${resource.kind}`)
        if (resource.kind === 'sprouts') return JSON.stringify({ created: { on: 1 }, seeds: {
            storage: {}, database: { parent: 'storage' }, array: { parent: 'database' }, object: { parent: 'array' }
        } })
        if (resource.kind === 'sprout') return JSON.stringify({ created: { on: 1 }, indexes: [] })
        if (resource.kind === 'leaf') return JSON.stringify({ object: leafValues.get(resource.uuid) })
        return undefined
    }
    await syncResources({ organizationId: 'org' }, {
        list: async resource => resource.kind === 'leaf' ? leavesBySeed.get(resource.seed) ?? [] : [],
        listExternal: async resource => resource.kind === 'leaf' ? leavesBySeed.get(resource.seed) ?? [] : [],
        execute: async resource => resourceData(resource),
        read: async resource => resourceData(resource),
        write: async resource => { seen.push(`write:${resource.kind}`); return { accepted: true } },
        writeLocal: async resource => { seen.push(`writeLocal:${resource.kind}`); return { accepted: true } }
    })
    assert.equal(seen.some(value => value.includes(':binary')), false)
    assert.ok(seen.includes('read:leaf'), 'the binary-bearing Leaf participates in ordinary sync traversal')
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
