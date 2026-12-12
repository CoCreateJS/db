import test from 'node:test'
import assert from 'node:assert/strict'
import DB from '../test-support/database.mjs'
import { executePersistence, mirrorAwareness, resolveAwareness } from '../src/server/persistence/index.js'
import { waitForCondition, waitForIdle } from './benchmarks/shared/wait-for-index.mjs'
import { MemoryDisk } from '../test-support/memory-disk.mjs'

const localScope = { organizationId: 'org', storage: 'main', database: 'app', array: 'items' }

test('CRUD responds before awareness registration and persists compact resource identities', async () => {
    const propagated = []
    const persistence = new MemoryDisk()
    const server = { id: 'server-a', clusterId: 'cluster-a', workerId: 3,
        send: async value => { propagated.push(value); return value } }
    const db = await DB(server, { persistence })
    const runtime = db
    try {
        const result = await db.execute({ ...localScope, execute: 'db.object.create', object: { uuid: 'item-a', value: 1 } })
        assert.equal(result.success, true, result.error?.join('; '))
        assert.equal(result.object[0].uuid, 'item-a')

        await waitForCondition(() => propagated.some(value => value.execute === 'db.object.update' &&
            value.object?.some(item => item.resourceId === 'item-a' && item.workers)))
        const registration = propagated.find(value => value.execute === 'db.object.update' &&
            value.object?.some(item => item.resourceId === 'item-a' && item.workers))
        const awareness = registration.object.find(item => item.resourceId === 'item-a')
        assert.match(awareness.uuid, /^awareness-[a-f0-9]{32}$/)
        assert.equal(awareness.serverId, 'server-a')
        assert.equal(awareness.clusterId, 'cluster-a')
        assert.deepEqual(awareness.workers, [3])

        await waitForCondition(() => persistence.hasLeaf(awareness.uuid))
        await waitForIdle(runtime)
        assert.equal(persistence.hasLeaf(awareness.uuid), true, 'awareness resources use ordinary persistence')
        const awarenessArrayIds = propagated.filter(value => value.execute === 'db.array.create')
            .map(value => value.array?.[0]).filter(Boolean)
        assert.deepEqual(awarenessArrayIds.map(value => value.name).sort(),
            ['branch', 'leaf', 'root', 'roots'])
        assert.equal(new Set(awarenessArrayIds.map(value => value.uuid)).size, 4)
        assert.ok(awarenessArrayIds.every(value => value.parent === awarenessArrayIds[0].parent))
        const databaseUuid = awarenessArrayIds[0].parent
        const database = await db.execute({ organizationId: 'org', storage: 'system', execute: 'db.database.read',
            database: { uuid: databaseUuid } })
        assert.equal(database.success, true, database.error?.join('; '))
        assert.equal(database.database[0].name, 'awareness')
        assert.ok(database.database[0].parent, 'database parent is the system storage UUID')

        const selfResources = new Set([...awarenessArrayIds.map(value => value.uuid), databaseUuid, database.database[0].parent])
        assert.equal(propagated.some(value => value.object?.some(item => selfResources.has(item.resourceId))), false,
            'awareness-owned hierarchy resources do not register themselves')
        const organizationEntry = runtime.trees.organizations.get('org')
        const identity = { kind: 'leaf', primary: databaseUuid, uuid: awarenessArrayIds[0].uuid,
            organizationId: 'org', operation: 'write' }
        const sentBeforeSelfChecks = propagated.length
        for (const resource of [
            { ...identity, uuid: awarenessArrayIds[0].uuid },
            { ...identity, kind: 'branch', uuid: awarenessArrayIds[1].uuid },
            { ...identity, primary: awarenessArrayIds.find(value => value.name === 'leaf').uuid, uuid: 'awareness-owned-leaf' },
            { ...identity, kind: 'roots', primary: database.database[0].parent, uuid: databaseUuid },
            { ...identity, kind: 'roots', primary: 'org', uuid: database.database[0].parent }
        ]) await mirrorAwareness(organizationEntry.awarenessExecute, server, resource)
        assert.equal(propagated.length, sentBeforeSelfChecks, 'identity checks suppress registration for awareness resources')
        const missOnlyAdapter = { queue: Object.create(null), async execute(request) {
            if (request.operation === 'read') { const error = new Error('missing'); error.code = 'ENOENT'; throw error }
            return true
        } }
        const beforeSelfDiscovery = propagated.length
        await executePersistence({ uuid: databaseUuid, organizationId: 'org', persistence: missOnlyAdapter,
            awarenessExecute: organizationEntry.awarenessExecute, awarenessServer: server },
        { operation: 'read', kind: 'leaf', primary: databaseUuid, uuid: awarenessArrayIds[0].uuid })
        assert.equal(propagated.length, beforeSelfDiscovery, 'awareness resources do not trigger peer discovery')

        const count = propagated.length
        await db.execute({ ...localScope, execute: 'db.object.read', object: { uuid: 'item-a' } })
        await waitForIdle(runtime)
        assert.equal(propagated.length, count, 'a known resource is not registered again on read')

        const deleted = await db.execute({ ...localScope, execute: 'db.object.delete', object: { uuid: 'item-a' } })
        assert.equal(deleted.success, true, deleted.error?.join('; '))
        await waitForCondition(() => propagated.some(value => value.execute === 'db.object.delete' &&
            value.object?.some(item => item.uuid === awareness.uuid)))
    } finally { await db.close() }
})

test('an available awareness peer supplies and locally caches a missing resource', async () => {
    const snapshot = { uuid: 'remote-item', value: 'restored', _tree: 'object', parent: undefined, _id: 'remote-id' }
    const sent = []
    const persistence = new MemoryDisk()
    const db = await DB({ id: 'server-b', workerId: 1, send: async value => {
        sent.push(value)
        if (value.execute === 'db.persistence.read' && value.server === 'server-peer')
            return { ...value, data: JSON.stringify({ object: snapshot }), success: true }
        return value
    } }, { persistence })
    const runtime = db
    try {
        const local = await db.execute({ ...localScope, execute: 'db.object.create', object: { uuid: 'local-item', value: 1 } })
        assert.equal(local.success, true, local.error?.join('; '))
        await waitForCondition(() => sent.some(value => value.execute === 'db.object.update' &&
            value.object?.some(item => item.resourceId === 'local-item')))
        const localRegistration = sent.find(value => value.execute === 'db.object.update' &&
            value.object?.some(item => item.resourceId === 'local-item')).object.find(item => item.resourceId === 'local-item')
        snapshot.parent = local.object[0].parent
        const leavesArray = sent.find(value => value.execute === 'db.array.create' && value.array?.[0]?.name === 'leaf').array[0]
        const peerAwareness = await db.execute({ organizationId: 'org', storage: 'system', database: 'awareness',
            array: { uuid: leavesArray.uuid }, execute: 'db.object.create', object: {
                uuid: 'peer-awareness-entry', resourceId: snapshot.uuid, primary: localRegistration.primary,
                kind: 'leaf', serverId: 'server-peer', workers: [1]
            } })
        assert.equal(peerAwareness.success, true, peerAwareness.error?.join('; '))
        await waitForIdle(runtime)
        await new Promise(resolve => setTimeout(resolve, 25))
        const peerLookup = await db.execute({ organizationId: 'org', storage: 'system', database: 'awareness',
            array: { uuid: leavesArray.uuid }, execute: 'db.object.read',
            filter: { query: { primary: localRegistration.primary, resourceId: snapshot.uuid, kind: 'leaf' }, limit: 0 } })
        assert.equal(peerLookup.object.length, 1, JSON.stringify(peerLookup))

        const result = await db.execute({ ...localScope, execute: 'db.object.read', object: { uuid: snapshot.uuid } })
        assert.equal(result.success, true, result.error?.join('; '))
        assert.ok(sent.some(value => value.execute === 'db.persistence.read' && value.server === 'server-peer'),
            JSON.stringify(sent.filter(value => value.execute === 'db.persistence.read')))
        assert.equal(result.object[0].value, snapshot.value)
        assert.equal(result.object[0]._id, snapshot._id)
        await waitForIdle(runtime)
        await persistence.idle()
        assert.equal(persistence.hasLeaf(snapshot.uuid), true, JSON.stringify(persistence.events.slice(-20)))
        assert.equal(JSON.parse(persistence.readLeaf(snapshot.uuid)).object._id, snapshot._id)
    } finally { await db.close() }
})

test('awareness mirrors each canonical persistence kind into its matching array', async () => {
    const propagated = []
    const db = await DB({ id: 'server-kinds', workerId: 2, send: async value => { propagated.push(value); return value } },
        { persistence: new MemoryDisk() })
    const runtime = db
    try {
        await db.execute({ ...localScope, execute: 'db.object.create', object: { uuid: 'seed', value: 1 } })
        const organizationEntry = runtime.trees.organizations.get('org')
        const awareness = await resolveAwareness(organizationEntry.awarenessExecute, 'org')
        for (const kind of ['roots', 'root', 'branch', 'leaf']) {
            const resource = { kind, organizationId: 'org', primary: 'resource-primary', uuid: `resource-${kind}`, operation: 'write' }
            await mirrorAwareness(organizationEntry.awarenessExecute, { id: 'server-kinds', workerId: 2 }, resource,
                awareness.storage)
            await waitForIdle(runtime)
            const array = awareness.arrays[kind]
            const result = await db.execute({ organizationId: 'org', storage: 'system', database: 'awareness',
                array: { uuid: array.uuid }, execute: 'db.object.read',
                filter: { query: { kind, primary: resource.primary, resourceId: resource.uuid }, limit: 0 } })
            assert.equal(result.success, true, result.error?.join('; '))
            assert.equal(result.object.length, 1, `${kind} registration exists in matching awareness array`)
            assert.equal(result.object[0].kind, kind)
        }
        const mirrored = new Set(propagated.filter(value => value.execute === 'db.object.update')
            .flatMap(value => value.object ?? []).map(item => item.resourceId).filter(value => value?.startsWith('resource-')))
        assert.deepEqual([...mirrored].sort(), ['resource-branch', 'resource-leaf', 'resource-root', 'resource-roots'])
    } finally { await db.close() }
})

test('awareness discovers and caches peer data for every canonical persistence kind', async () => {
    const peerReads = []
    const persistence = new MemoryDisk()
    const server = { id: 'server-local', workerId: 1, send: async request => {
        if (request.execute !== 'db.persistence.read' || request.server !== 'server-peer') return request
        peerReads.push(request)
        return { success: true, data: JSON.stringify({ [request.kind]: request.uuid, source: 'peer' }) }
    } }
    const db = await DB(server, { persistence })
    const runtime = db
    try {
        await db.execute({ ...localScope, execute: 'db.object.create', object: { uuid: 'discovery-seed', value: 1 } })
        const organizationEntry = runtime.trees.organizations.get('org')
        const awareness = await resolveAwareness(organizationEntry.awarenessExecute, 'org')
        const cached = []
        const cache = { queue: {}, execute(request) {
            if (request.operation === 'read') return undefined
            if (request.operation === 'write') cached.push(request)
            return true
        } }
        const resources = [
            { kind: 'roots', primary: 'peer-org', uuid: 'peer-org' },
            { kind: 'root', primary: 'peer-primary', uuid: 'peer-primary' },
            { kind: 'branch', primary: 'peer-primary', uuid: 'peer-branch' },
            { kind: 'leaf', primary: 'peer-primary', uuid: 'peer-leaf' }
        ]
        for (const resource of resources) {
            await db.execute({ execute: 'db.object.create', organizationId: 'org', storage: 'system', database: 'awareness',
                array: { uuid: awareness.arrays[resource.kind].uuid }, object: {
                    uuid: `peer-location-${resource.kind}`, resourceId: resource.uuid,
                    primary: resource.primary, kind: resource.kind, serverId: 'server-peer', workers: [4]
                } })
        }
        await waitForIdle(runtime)
        const context = { organizationId: 'org', persistence: cache, awarenessExecute: organizationEntry.awarenessExecute,
            awarenessServer: server }
        for (const resource of resources) {
            const value = await executePersistence(context, { operation: 'read', ...resource })
            assert.equal(value, JSON.stringify({ [resource.kind]: resource.uuid, source: 'peer' }))
            assert.equal(peerReads.at(-1).kind, resource.kind)
        }
        assert.deepEqual(peerReads.map(request => request.kind), ['roots', 'root', 'branch', 'leaf'])
        assert.equal(peerReads.every(request => request.server === 'server-peer' && request.worker === 4), true)
        assert.deepEqual(cached.map(request => request.kind), ['roots', 'root', 'branch', 'leaf'],
            'peer results are cached through the normal persistence interface')
    } finally { await db.close() }
})
