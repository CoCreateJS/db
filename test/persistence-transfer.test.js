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

test('sync compares opaque binary bytes without JSON parsing or listing resources', async () => {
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
        if (resource.kind === 'binary') return Buffer.from([1, 2, 3])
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
    assert.ok(seen.includes('read:binary'))
    assert.equal(seen.some(value => value.startsWith('list:binary')), false)
    assert.equal(seen.some(value => value.startsWith('write:binary') || value.startsWith('writeLocal:binary')), false)
    assert.ok(seen.includes('read:leaf'), 'the binary-bearing Leaf participates in ordinary sync traversal')
})

function syncBinaryFixture({ organizationId = 'sync-org', array = 'items', localObject, externalObject,
    localBinaries = new Map(), externalBinaries = new Map(), rejectWrite } = {}) {
    const events = []
    const definitions = { storage: {}, database: { parent: 'storage' }, array: { parent: 'database' }, object: { parent: 'array' } }
    const structuralLeaves = new Map([
        [`${organizationId}/storage/sprout.json`, [{ _tree: 'storage', name: 'tenant', created: { on: 1 } }]],
        [`${organizationId}/tenant/database/sprout.json`, [{ _tree: 'database', name: 'app', created: { on: 1 } }]],
        [`${organizationId}/tenant/app/array/sprout.json`, [{ _tree: 'array', name: array, created: { on: 1 } }]]
    ])
    const objectSeed = `${organizationId}/tenant/app/${array}/sprout.json`
    const leafData = object => object ? JSON.stringify({ object }) : undefined
    const localLeaf = leafData(localObject), externalLeaf = leafData(externalObject)
    const bytes = (resources, uuid) => resources.get(uuid)
    const raw = (resource, side) => {
        if (resource.kind === 'sprouts') return JSON.stringify({ created: { on: 1 }, seeds: definitions })
        if (resource.kind === 'sprout') return JSON.stringify({ created: { on: 1 }, indexes: [] })
        if (resource.kind === 'leaf') {
            const values = structuralLeaves.get(resource.seed)
            if (values) return JSON.stringify({ object: values[0] })
            if (resource.seed === objectSeed) return side === 'local' ? localLeaf : externalLeaf
        }
        if (resource.kind === 'binary') return bytes(side === 'local' ? localBinaries : externalBinaries, resource.uuid)
    }
    const listSide = side => async resource => {
        if (resource.kind !== 'leaf') return []
        const values = structuralLeaves.get(resource.seed)
        if (values) return [values[0]._tree === 'storage' ? 'storage-leaf' : values[0]._tree === 'database' ? 'database-leaf' : 'array-leaf']
        if (resource.seed === objectSeed && (side === 'local' ? localLeaf : externalLeaf) !== undefined) return ['object-leaf']
        return []
    }
    const writeSide = side => async resource => {
        events.push({ side, resource })
        if (resource.kind === rejectWrite) return { accepted: false }
        if (resource.kind === 'binary') (side === 'local' ? localBinaries : externalBinaries).set(resource.uuid, resource.data)
        return { accepted: true }
    }
    return {
        events,
        run: () => syncResources({ organizationId }, {
            list: listSide('local'), listExternal: listSide('external'),
            execute: async resource => raw(resource, 'local'),
            read: async resource => raw(resource, 'external'),
            write: writeSide('external'), writeLocal: writeSide('local')
        })
    }
}

test('sync reconciles binary references from both Leaves before publishing either Leaf', async () => {
    const localBytes = Buffer.from([4, 5]), externalBytes = Buffer.from([6]), sharedBytes = Buffer.from([9]), emptyBytes = Buffer.alloc(0)
    const fixture = syncBinaryFixture({ array: 'other-items',
        localObject: { uuid: 'object-leaf', created: { on: 2 }, local: { $binary: 'local-id' },
            nested: [{ repeated: { $binary: 'local-id' } }], empty: { $binary: 'empty-id' } },
        externalObject: { uuid: 'object-leaf', created: { on: 1 }, external: { $binary: 'external-id' },
            shared: { $binary: 'shared-id' } },
        localBinaries: new Map([['local-id', localBytes], ['empty-id', emptyBytes], ['shared-id', sharedBytes]]),
        externalBinaries: new Map([['external-id', externalBytes], ['shared-id', Buffer.from([9])]])
    })
    await fixture.run()

    const writes = fixture.events.filter(({ resource }) => ['binary', 'leaf'].includes(resource.kind))
    const localCopy = writes.find(event => event.side === 'external' && event.resource.kind === 'binary' && event.resource.uuid === 'local-id')
    const remoteCopy = writes.find(event => event.side === 'local' && event.resource.kind === 'binary' && event.resource.uuid === 'external-id')
    const emptyCopy = writes.find(event => event.side === 'external' && event.resource.kind === 'binary' && event.resource.uuid === 'empty-id')
    assert.ok(localCopy && remoteCopy && emptyCopy)
    assert.equal(localCopy.resource.data, localBytes)
    assert.equal(remoteCopy.resource.data, externalBytes)
    assert.equal(emptyCopy.resource.data, emptyBytes)
    assert.equal(writes.some(event => event.resource.kind === 'binary' && event.resource.uuid === 'shared-id'), false)
    for (const side of ['local', 'external']) {
        const leafIndex = writes.findIndex(event => event.side === side && event.resource.kind === 'leaf')
        for (const event of writes.filter(event => event.side === side && event.resource.kind === 'binary'))
            assert.ok(writes.indexOf(event) < leafIndex, `${side} binary writes precede reconciled Leaf write`)
    }
    const leafWrite = writes.find(event => event.resource.kind === 'leaf')
    const reconciled = JSON.parse(leafWrite.resource.data).object
    assert.equal(reconciled.local.$binary, 'local-id')
    assert.equal(reconciled.external.$binary, 'external-id')
    assert.equal(reconciled.nested[0].repeated.$binary, 'local-id')
    assert.equal(leafWrite.resource.seeds.array, 'other-items')
    assert.equal(leafWrite.resource.organizationId, 'sync-org')
})

test('sync copies a binary missing at either endpoint and leaves identical resources untouched', async () => {
    const data = Buffer.from([1, 0, 255])
    const localMissing = syncBinaryFixture({ localObject: { uuid: 'object-leaf', created: { on: 1 }, src: { $binary: 'from-external' } },
        externalObject: undefined, externalBinaries: new Map([['from-external', data]]) })
    await localMissing.run()
    assert.ok(localMissing.events.some(({ side, resource }) => side === 'local' && resource.kind === 'binary' && resource.uuid === 'from-external'))

    const externalMissing = syncBinaryFixture({ localObject: { uuid: 'object-leaf', created: { on: 2 }, src: { $binary: 'from-local' } },
        externalObject: undefined, localBinaries: new Map([['from-local', data]]) })
    await externalMissing.run()
    assert.ok(externalMissing.events.some(({ side, resource }) => side === 'external' && resource.kind === 'binary' && resource.uuid === 'from-local'))

    const identical = syncBinaryFixture({ localObject: { uuid: 'object-leaf', created: { on: 1 }, src: { $binary: 'same' } },
        externalObject: { uuid: 'object-leaf', created: { on: 1 }, src: { $binary: 'same' } },
        localBinaries: new Map([['same', Buffer.from([3, 4])]]), externalBinaries: new Map([['same', Uint8Array.from([3, 4])]]) })
    await identical.run()
    assert.equal(identical.events.some(({ resource }) => resource.kind === 'binary'), false)
})

test('sync stops before Leaf writes for missing binaries, conflicting bytes, and rejected binary writes', async () => {
    const leaf = { uuid: 'object-leaf', created: { on: 2 }, src: { $binary: 'required' } }
    const missing = syncBinaryFixture({ localObject: leaf, externalObject: leaf })
    await assert.rejects(missing.run(), /Export binary resource missing: required/)
    assert.equal(missing.events.some(({ resource }) => resource.kind === 'leaf'), false)

    const conflicting = syncBinaryFixture({ localObject: leaf, externalObject: leaf,
        localBinaries: new Map([['required', Buffer.from([1])]]), externalBinaries: new Map([['required', Buffer.from([2])]]) })
    await assert.rejects(conflicting.run(), /Sync binary resource conflict: required/)
    assert.equal(conflicting.events.some(({ resource }) => resource.kind === 'leaf'), false)

    const rejected = syncBinaryFixture({ localObject: leaf, externalObject: undefined,
        localBinaries: new Map([['required', Buffer.from([1])]]), rejectWrite: 'binary' })
    await assert.rejects(rejected.run(), /Sync binary write failed: required/)
    assert.equal(rejected.events.some(({ resource }) => resource.kind === 'leaf'), false)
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
