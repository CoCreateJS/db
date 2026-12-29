import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import DB from '../src/server/index.js'
import { databaseRuntimes } from '../src/server/context.js'
import { dbAwareness, initAwareness } from '../src/server/persistence/awareness.js'
import { encode } from '@cocreate/coson'

function observeClientRegistrations(db) {
    const runtime = databaseRuntimes.get(db)
    const execute = runtime.execute.bind(runtime)
    const calls = []
    runtime.execute = (request, options) => {
        const result = execute(request, options)
        if (request.storage === 'system' && request.database === 'awareness' && request.array === 'objects' &&
            (request.object?.clientId !== undefined || request.filter?.query?.clientId !== undefined))
            calls.push({ request: structuredClone(request), options, result })
        return result
    }
    return calls
}

async function settleClientRegistrations(calls, from = 0) {
    await Promise.all(calls.slice(from).map(({ result }) => result))
}

const exactClientQuery = (address, holder) => ({
    storage: address.storage ?? { $exists: false },
    database: address.database ?? { $exists: false },
    array: address.array ?? { $exists: false },
    object: address.object ?? { $exists: false },
    clientId: holder.clientId,
    serverId: holder.serverId,
    clusterId: holder.clusterId ?? { $exists: false },
    workerId: holder.workerId
})

const readClientRegistrations = (db, organizationId, query) => db.execute({
    execute: 'db.object.read', organizationId, storage: 'system', database: 'awareness', array: 'objects',
    filter: { query, limit: 0 }
}, { send: false })

test('Persistence idle observes awareness work spawned by final local persistence writes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-awareness-close-'))
    const errors = []
    const server = new EventEmitter()
    server.id = 'awareness-close-server'
    server.organizationId = 'awareness-close-org'
    const options = { prompt: false, config: { persistence: { path: directory } }, onError: error => errors.push(error) }
    let db = await DB.init(server, options)
    const createMany = async (database, prefix, count) => {
        const results = await Promise.all(Array.from({ length: count }, (_, i) => database.execute({
            organizationId: server.organizationId, storage: 'test', database: 'app', array: 'items',
            execute: 'object.create', object: { uuid: `${prefix}-${i}` }
        })))
        assert.ok(results.every(result => result.success), results.flatMap(result => result.error ?? []).join('; '))
        const leaves = results.flatMap(result => result.object)
        assert.equal(new Set(leaves.map(leaf => leaf.parent)).size, 1)
        return leaves
    }
    try {
        await createMany(db, 'awareness-close-item', 8)
        await db.persistence?.idle()
        await db.trees.close()
        await db.persistence?.idle()
        await createMany(db, 'awareness-after-eviction', 4)
        await db.persistence?.idle()
        await db.trees.close()
        await db.persistence?.idle()
        db = await DB.init(server, options)
        await createMany(db, 'awareness-after-restart', 4)
        await db.persistence?.idle()
        await db.trees.close()
        await db.persistence?.idle()
        assert.deepEqual(errors, [])
    } finally {
        await db.trees.close()
        await db.persistence?.idle()
        await rm(directory, { recursive: true, force: true })
    }
})


test('Awareness idle does not disable subsequent notifications', async () => {
    const errors = []
    let attempts = 0
    const awareness = initAwareness({ server: { id: 'test-server' },
        awarenessExecute: async () => { attempts++; throw new Error('test notification') },
        onError: error => errors.push(error) })
    const request = { operation: 'write', kind: 'leaf', organizationId: 'test-org', seed: 'tree', uuid: 'leaf' }
    awareness.notify({ ...request, seeds: { storage: 'system', database: 'awareness' } })
    assert.equal(await awareness.idle(), false)
    assert.equal(attempts, 0)
    awareness.notify(request)
    assert.equal(await awareness.idle(), true)
    assert.equal(await awareness.idle(), false)
    awareness.notify(request)
    assert.equal(await awareness.idle(), true)
    assert.equal(attempts, 2)
    assert.equal(errors.length, 2)
    assert.equal(await awareness.idle(), false)
    assert.equal(awareness.close, undefined)
})

test('Awareness registers its Sprout while suppressing Awareness Leaves and shared reads', async () => {
    const registered = []
    let awareness
    awareness = initAwareness({ server: { id: 'test-server' },
        awarenessExecute: async request => {
            registered.push(request)
            awareness.notify({ operation: 'write', kind: 'sprout', organizationId: 'test-org',
                seed: 'objects', uuid: 'awareness-objects-sprout', seeds: systemSeeds })
            awareness.notify({ operation: 'write', kind: 'leaf', organizationId: 'test-org',
                seed: 'objects', uuid: 'registration',
                seeds: { storage: 'system', database: 'awareness', array: 'objects' } })
            return { success: true }
        } })
    const systemSeeds = { storage: 'system', database: 'awareness', array: 'objects' }
    awareness.notify({ operation: 'write', kind: 'sprout', organizationId: 'test-org',
        seed: 'objects', uuid: 'awareness-objects-sprout', seeds: systemSeeds })
    awareness.notify({ operation: 'write', kind: 'leaf', organizationId: 'test-org',
        seed: 'objects', uuid: 'awareness-leaf', seeds: systemSeeds })
    awareness.notify({ operation: 'write', kind: 'sprout', organizationId: 'test-org',
        seed: 'system', uuid: 'system', seeds: { storage: 'system' } })
    awareness.notify({ operation: 'read', kind: 'sprout', organizationId: 'test-org',
        seed: 'system', uuid: 'system', seeds: {} })
    assert.equal(await awareness.idle(), true)
    assert.equal(await awareness.idle(), false)
    awareness.notify({ operation: 'read', kind: 'sprout', organizationId: 'test-org',
        seed: 'objects', uuid: 'awareness-objects-sprout', seeds: systemSeeds })
    assert.equal(await awareness.idle(), false)
    assert.equal(registered.length, 1)
    assert.deepEqual(registered[0].object, {
        storage: 'system', database: 'awareness', array: 'objects', serverId: 'test-server'
    })
    assert.deepEqual(registered[0].filter.query, {
        storage: 'system', database: 'awareness', array: 'objects', object: { $exists: false },
        serverId: 'test-server', clusterId: { $exists: false }, workerId: { $exists: false },
        clientId: { $exists: false }
    })
    assert.equal(registered[0].organizationId, 'test-org')
})

test('Awareness Sprout registration keeps its UUID across repeated acquisition', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-awareness-sprout-'))
    const server = new EventEmitter()
    server.id = 'awareness-sprout-server'
    server.workerId = 0
    server.organizationId = 'awareness-sprout-org'
    let db
    try {
        db = await DB.init(server, { prompt: false, config: { persistence: { path: directory } } })
        const request = { operation: 'write', kind: 'sprout', organizationId: server.organizationId,
            seed: 'objects', uuid: 'awareness-objects-sprout', path: '/system/awareness/objects',
            seeds: { storage: 'system', database: 'awareness', array: 'objects' } }
        const execute = value => db.execute(value)
        await dbAwareness(execute, server, request)
        await db.persistence?.idle()
        const query = () => db.execute({ execute: 'db.object.read', organizationId: server.organizationId,
            storage: 'system', database: 'awareness', array: 'objects',
            filter: { query: { storage: 'system', database: 'awareness', array: 'objects',
                object: { $exists: false }, serverId: server.id, clusterId: { $exists: false }, workerId: 0 }, limit: 0 } })
        const first = await query()
        assert.equal(first.success, true, first.error?.join('; '))
        assert.equal(first.object.length, 1)
        const registrationUuid = first.object[0].uuid

        await dbAwareness(execute, server, request)
        await db.persistence?.idle()
        const second = await query()
        assert.equal(second.success, true, second.error?.join('; '))
        assert.equal(second.object.length, 1)
        assert.equal(second.object[0].uuid, registrationUuid)
    } finally {
        await db?.trees?.close()
        await db?.persistence?.idle()
        await rm(directory, { recursive: true, force: true })
    }
})

test('Root directory persistence writes do not create Awareness records', async () => {
    let attempts = 0
    const result = await dbAwareness(async () => { attempts++; return { success: true } }, { id: 'test-server' }, {
        operation: 'write', kind: 'root', organizationId: 'test-org', seed: 'tree', uuid: 'directory'
    })
    assert.equal(result, undefined)
    assert.equal(attempts, 0)
})

test('Awareness preserves an absent worker identity separately from worker zero', async () => {
    let request
    await dbAwareness(async value => { request = value; return { success: true } }, { id: 'primary-server' }, {
        operation: 'write', kind: 'leaf', organizationId: 'test-org', seed: 'tree', uuid: 'leaf',
        seeds: { storage: 'dev', database: 'app', array: 'items' }
    })
    assert.equal(Object.hasOwn(request.object, 'workerId'), false)
    assert.equal(request.filter.query.workerId.$exists, false)
})

test('Awareness object Leaf CRUD propagates through its containing Sprout', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-awareness-broadcast-'))
    const sent = []
    const server = new EventEmitter()
    server.id = 'awareness-broadcast-server'
    server.workerId = 1
    server.organizationId = 'awareness-broadcast-org'
    server.send = async payload => { sent.push(payload) }
    let db
    try {
        const send = server.send
        server.send = undefined
        db = await DB.init(server, { prompt: false, config: { persistence: { path: directory } } })
        // Initialize the unified Awareness collection locally before enabling the mock transport.
        const prepare = await db.execute({ organizationId: server.organizationId, storage: 'system', database: 'awareness',
            array: 'objects', execute: 'object.create', object: { uuid: 'awareness-prepare' } })
        assert.equal(prepare.success, true, prepare.error?.join('; '))
        await db.persistence?.idle()
        const cleanup = await db.execute({ organizationId: server.organizationId, storage: 'system', database: 'awareness',
            array: 'objects', execute: 'object.delete', object: { uuid: 'awareness-prepare' } })
        assert.equal(cleanup.success, true, cleanup.error?.join('; '))
        await db.persistence?.idle()
        const holders = await db.execute({ organizationId: server.organizationId, storage: 'system', database: 'awareness',
            array: 'objects', execute: 'db.object.read', filter: { query: { storage: 'system', database: 'awareness',
                array: 'objects', object: { $exists: false }, serverId: server.id,
                clusterId: { $exists: false }, workerId: server.workerId }, limit: 0 } })
        assert.equal(holders.success, true, holders.error?.join('; '))
        assert.ok(holders.object.some(holder => holder.storage === 'system' && holder.database === 'awareness' &&
            holder.array === 'objects' && !Object.hasOwn(holder, 'object') && holder.workerId === server.workerId))
        server.send = send
        const result = await db.execute({
            organizationId: server.organizationId, storage: 'test', database: 'app', array: 'items',
            execute: 'object.create', object: { uuid: 'awareness-broadcast-item' }
        })
        assert.equal(result.success, true)
        await db.persistence?.idle()
        const outgoing = sent.find(payload => payload.storage === 'system' && payload.database === 'awareness' &&
            (payload.array?.name === 'objects' || payload.array === 'objects') && payload.execute === 'db.object.create')
        assert.ok(outgoing)
        assert.equal(outgoing.organizationId, server.organizationId)
        assert.deepEqual([outgoing.cluster, outgoing.server, outgoing.worker], [undefined, undefined, undefined])
        assert.equal(Object.hasOwn(outgoing, 'awareness'), false)
        const assertPlainReplay = replay => {
            assert.ok(replay)
            assert.deepEqual([replay.cluster, replay.server, replay.worker], [undefined, undefined, undefined])
            assert.equal(Object.hasOwn(replay, 'awareness'), false)
            for (const record of [...(replay.object ?? []), ...(replay.$update ?? [])]) {
                assert.equal(Object.getOwnPropertySymbols(record).some(symbol =>
                    Object.getOwnPropertyDescriptor(record, symbol)?.enumerable), false)
            }
            assert.doesNotThrow(() => encode(replay))
        }
        assertPlainReplay(outgoing)

        const registrationUuid = outgoing.object[0].uuid
        const beforeUpdate = sent.length
        const changed = await db.execute({ organizationId: server.organizationId, storage: 'system', database: 'awareness',
            array: 'objects', execute: 'db.object.update', uuid: 'awareness-change-request',
            object: { uuid: registrationUuid, note: 'changed' } })
        assert.equal(changed.success, true, changed.error?.join('; '))
        await db.persistence?.idle()
        const updateReplay = sent.slice(beforeUpdate).find(payload => payload.execute === 'db.object.update' &&
            payload.$update?.some(record => record.uuid === registrationUuid))
        assertPlainReplay(updateReplay)
        assert.equal(updateReplay.$update[0].uuid, registrationUuid)
        assert.equal(updateReplay.filter, undefined)
        assert.equal(updateReplay.upsert, undefined)

        const beforeUnchanged = sent.length
        const unchanged = await db.execute({ organizationId: server.organizationId, storage: 'system', database: 'awareness',
            array: 'objects', execute: 'db.object.update', uuid: 'awareness-unchanged-request',
            object: { uuid: registrationUuid, note: 'changed' } })
        assert.equal(unchanged.success, true, unchanged.error?.join('; '))
        assert.equal(sent.length, beforeUnchanged)

        const beforeDelete = sent.length
        const deleted = await db.execute({ organizationId: server.organizationId, storage: 'system', database: 'awareness',
            array: 'objects', execute: 'db.object.delete', uuid: 'awareness-delete-request',
            object: { uuid: registrationUuid } })
        assert.equal(deleted.success, true, deleted.error?.join('; '))
        await db.persistence?.idle()
        const deleteReplay = sent.slice(beforeDelete).find(payload => payload.execute === 'db.object.delete')
        assertPlainReplay(deleteReplay)
        assert.equal(deleteReplay.object[0].uuid, registrationUuid)
    } finally {
        await db?.trees?.close()
        await db?.persistence?.idle()
        await rm(directory, { recursive: true, force: true })
    }
})

test('Awareness registers and retrieves Sprout and Leaf resources through objects', async () => {
    const registered = []
    const discoveries = []
    const acquisitions = []
    const awarenessExecute = async request => {
        registered.push(request)
        return { success: true, object: [{ serverId: 'peer', workerId: 3, clusterId: 'cluster' }] }
    }
    const server = { id: 'local', workerId: 0, host: 'local.example',
        send: async request => { acquisitions.push(request); return { success: true, data: JSON.stringify(request) } } }
    server.send.getAwareness = async payload => {
        discoveries.push(payload)
        return [{ serverId: 'peer', workerId: 3, clusterId: 'cluster' }]
    }
    const awareness = initAwareness({ server, awarenessExecute })
    for (const kind of ['sprout', 'leaf']) {
        const scope = { storage: 'dev', database: 'app', array: 'items' }
        const request = { operation: 'write', kind, organizationId: 'org', seed: 'tree', uuid: `${kind}-uuid`,
            path: '/db', seeds: scope }
        const result = await dbAwareness(awarenessExecute, server, request)
        assert.equal(result.success, true)
        const registration = registered.at(-1)
        assert.equal(registration.array, 'objects')
        assert.equal(registration.organizationId, 'org')
        assert.equal(registration.cluster, undefined)
        assert.equal(registration.server, undefined)
        assert.equal(registration.worker, undefined)
        const address = { ...scope, ...(kind === 'leaf' ? { object: `${kind}-uuid` } : {}) }
        assert.deepEqual(registration.filter.query, {
            ...address,
            ...(kind === 'sprout' ? { object: { $exists: false } } : {}),
            serverId: 'local', clusterId: { $exists: false }, workerId: 0,
            clientId: { $exists: false }
        })

        const value = await awareness.acquire({ ...request, operation: 'read' })
        assert.deepEqual(discoveries.at(-1), { organizationId: 'org', ...address })
        assert.deepEqual(acquisitions.at(-1), {
            execute: 'db.persistence.read', organizationId: 'org', kind, seed: 'tree', uuid: `${kind}-uuid`,
            seeds: scope, path: '/db', localOnly: true, server: 'peer', cluster: 'cluster', worker: 3
        })
        const remote = JSON.parse(value)
        assert.equal(remote.kind, kind)
        assert.equal(remote.server, 'peer')
        assert.equal(remote.worker, 3)
    }
})

test('only Sprout and Leaf persistence resources generate Awareness registrations', async () => {
    const registered = []
    const awarenessExecute = async request => {
        registered.push(request)
        return { success: true }
    }
    const server = { id: 'local-server' }
    for (const kind of ['sprout', 'leaf']) {
        for (const operation of ['write', 'read', 'delete']) {
            const result = await dbAwareness(awarenessExecute, server, {
                operation, kind, organizationId: 'org', seed: 'tree', uuid: `${kind}-${operation}`,
                seeds: { storage: 'dev', database: 'app', array: 'items' }
            })
            assert.equal(result.success, true)
            assert.equal(registered.at(-1).array, 'objects')
            assert.equal(registered.at(-1).organizationId, 'org')
            assert.deepEqual(registered.at(-1).filter.query, {
                storage: 'dev', database: 'app', array: 'items',
                ...(kind === 'leaf' ? { object: `${kind}-${operation}` } : { object: { $exists: false } }),
                serverId: 'local-server', clusterId: { $exists: false }, workerId: { $exists: false },
                clientId: { $exists: false }
            })
            for (const key of ['resourceId', 'seed', 'kind', 'path'])
                assert.equal(Object.hasOwn(registered.at(-1).object ?? {}, key), false)
            assert.equal(registered.at(-1).execute, operation === 'delete' ? 'db.object.delete' : 'db.object.update')
        }
    }
    const eligibleCalls = registered.length
    for (const kind of ['sprouts', 'root', 'branch', 'seed']) {
        for (const operation of ['write', 'read', 'delete']) {
            const result = await dbAwareness(awarenessExecute, server, {
                operation, kind, organizationId: 'org', seed: 'tree', uuid: `${kind}-${operation}`
            })
            assert.equal(result, undefined)
        }
    }
    assert.equal(registered.length, eligibleCalls)
})

test('server-owned client registrations use exact canonical addresses from organization through object depth', async () => {
    const cases = [
        { name: 'organization', seeds: { array: {}, object: { parent: 'array' } }, sprout: {}, arrayLeaf: {} },
        { name: 'storage', seeds: { storage: {}, array: { parent: 'storage' }, object: { parent: 'array' } },
            sprout: { storage: 'dev' }, arrayLeaf: { storage: 'dev' } },
        { name: 'database', seeds: { storage: {}, database: { parent: 'storage' }, array: { parent: 'database' }, object: { parent: 'array' } },
            sprout: { storage: 'dev', database: 'app' }, arrayLeaf: { storage: 'dev', database: 'app' } },
        { name: 'array', seeds: { storage: {}, database: { parent: 'storage' }, array: { parent: 'database' }, object: { parent: 'array' } },
            sprout: { storage: 'dev', database: 'app', array: 'items' },
            arrayLeaf: { storage: 'dev', database: 'app', array: 'items' } }
    ]

    for (const entry of cases) {
        const server = new EventEmitter()
        Object.assign(server, { id: `client-${entry.name}-server`, workerId: 0 })
        const db = await DB.init(server, { prompt: false, persistence: false, seeds: entry.seeds })
        const calls = observeClientRegistrations(db)
        const organizationId = `client-${entry.name}-org`
        const holder = { clientId: 'browser-client', serverId: server.id, workerId: 0 }
        try {
            const createPayload = entry.name === 'array'
                ? { organizationId, clientId: holder.clientId, storage: 'dev', database: 'app', array: 'items',
                    execute: 'db.object.create', object: { uuid: 'depth-object', value: 1 } }
                : { organizationId, clientId: holder.clientId, storage: 'dev', database: 'app',
                    array: { name: 'items' }, execute: 'db.array.create' }
            const created = await db.execute(createPayload, { send: false })
            assert.equal(created.success, true, `${entry.name}: ${created.error?.join('; ')}`)
            await settleClientRegistrations(calls)
            const sproutCall = calls.at(-1).request
            assert.equal(sproutCall.upsert, true)
            assert.equal(sproutCall.awaitIndex, true)
            assert.deepEqual(calls.at(-1).options, { send: false })
            assert.deepEqual(sproutCall.object, { ...entry.sprout, clientId: holder.clientId,
                serverId: holder.serverId, workerId: holder.workerId })
            assert.deepEqual(sproutCall.filter.query, exactClientQuery(entry.sprout, holder))

            const sproutRows = await readClientRegistrations(db, organizationId, sproutCall.filter.query)
            assert.equal(sproutRows.success, true, `${entry.name}: ${sproutRows.error?.join('; ')}`)
            assert.equal(sproutRows.object.length, 1)
            const sproutUuid = sproutRows.object[0].uuid
            assert.ok(sproutUuid)
            assert.equal(sproutRows.object[0].serverId, holder.serverId)
            assert.equal(sproutRows.object[0].workerId, 0)
            assert.equal(Object.hasOwn(sproutRows.object[0], 'clusterId'), false)
            for (const key of ['resourceId', 'seed', 'kind', 'path'])
                assert.equal(Object.hasOwn(sproutRows.object[0], key), false, `${entry.name}: legacy ${key}`)

            // A second child create addresses the same containing Sprout and must upsert its existing record.
            const repeatedPayload = entry.name === 'array'
                ? { organizationId, clientId: holder.clientId, storage: 'dev', database: 'app', array: 'items',
                    execute: 'db.object.create', object: { uuid: 'depth-object-2', value: 2 } }
                : { organizationId, clientId: holder.clientId, storage: 'dev', database: 'app',
                    array: { name: 'other' }, execute: 'db.array.create' }
            const repeated = await db.execute(repeatedPayload, { send: false })
            assert.equal(repeated.success, true, `${entry.name}: ${repeated.error?.join('; ')}`)
            await settleClientRegistrations(calls, 1)
            const stable = await readClientRegistrations(db, organizationId, sproutCall.filter.query)
            assert.equal(stable.object.length, 1)
            assert.equal(stable.object[0].uuid, sproutUuid)

            const resourceUuid = entry.name === 'array' ? created.object[0].uuid : created.array[0].uuid
            const arrayRead = entry.name === 'array'
                ? await db.execute({ organizationId, clientId: holder.clientId, storage: 'dev', database: 'app', array: 'items',
                    execute: 'db.object.read', object: { uuid: resourceUuid }, filter: { key: 'value', limit: 0 } }, { send: false })
                : await db.execute({ organizationId, clientId: holder.clientId, storage: 'dev', database: 'app',
                    array: { uuid: resourceUuid }, execute: 'db.array.read' }, { send: false })
            assert.equal(arrayRead.success, true, `${entry.name}: ${arrayRead.error?.join('; ')}`)
            await settleClientRegistrations(calls, 2)
            const arrayLeafAddress = { ...entry.arrayLeaf, object: resourceUuid }
            assert.ok(calls.slice(2).some(call => JSON.stringify(call.request.object) === JSON.stringify({
                ...arrayLeafAddress, clientId: holder.clientId, serverId: holder.serverId, workerId: 0
            })), `${entry.name}: missing array Leaf address`)

            const exactLeaf = await readClientRegistrations(db, organizationId, exactClientQuery(arrayLeafAddress, holder))
            assert.equal(exactLeaf.success, true)
            assert.equal(exactLeaf.object.length, 1)
            assert.equal(exactLeaf.object[0].object, resourceUuid)
        } finally {
            await db.trees.close()
        }
    }
})

test('client CRUD subscriptions follow projected, grouped, upserted, and resolved multi-record access', async () => {
    const sent = []
    const server = new EventEmitter()
    Object.assign(server, { id: 'client-lifecycle-server', workerId: 0, clusterId: 'client-lifecycle-cluster',
        send: async payload => { sent.push(payload) } })
    const db = await DB.init(server, { prompt: false, persistence: false })
    const calls = observeClientRegistrations(db)
    const scope = { organizationId: 'client-lifecycle-org', storage: 'dev', database: 'app', array: 'items' }
    const clientId = 'browser-lifecycle-client'
    const holder = { clientId, serverId: server.id, clusterId: server.clusterId, workerId: 0 }
    const addressesSince = start => calls.slice(start).map(call => call.request.object)
    const settleFrom = start => settleClientRegistrations(calls, start)
    const getRegistration = async address => {
        const result = await readClientRegistrations(db, scope.organizationId, exactClientQuery(address, holder))
        assert.equal(result.success, true, result.error?.join('; '))
        return result.object
    }
    try {
        const created = await db.execute({ ...scope, clientId, execute: 'db.object.create', object: [
            { uuid: 'client-leaf-a', group: 'selected', value: 1 },
            { uuid: 'client-leaf-b', group: 'selected', value: 2 }
        ] })
        assert.equal(created.success, true, created.error?.join('; '))
        assert.equal(Object.hasOwn(created, 'awareness'), false)
        await settleFrom(0)
        assert.equal(calls.length, 1)
        assert.deepEqual(calls[0].request.object, { storage: 'dev', database: 'app', array: 'items', ...holder })
        assert.equal(calls[0].request.upsert, true)
        assert.equal(calls[0].request.awaitIndex, true)
        assert.deepEqual(calls[0].options, { send: false })
        assert.equal(sent.filter(payload => payload.execute === 'db.object.create').length, 1)
        const sproutRows = await getRegistration({ storage: 'dev', database: 'app', array: 'items' })
        assert.equal(sproutRows.length, 1)
        assert.equal(sproutRows[0].clusterId, holder.clusterId)
        assert.equal(sproutRows[0].workerId, 0)
        const sproutUuid = sproutRows[0].uuid

        const projected = await db.execute({ ...scope, clientId, execute: 'db.object.read',
            object: { uuid: 'client-leaf-a' }, filter: { key: 'value', limit: 0 } }, { send: false })
        assert.equal(projected.success, true, projected.error?.join('; '))
        assert.equal(projected.object[0].value, 1)
        assert.equal(Object.hasOwn(projected, 'awareness'), false)
        await settleFrom(1)
        assert.deepEqual(addressesSince(1), [
            { storage: 'dev', database: 'app', array: 'items', object: 'client-leaf-a', ...holder },
            { storage: 'dev', database: 'app', object: created.object[0].parent, ...holder }
        ])

        const grouped = await db.execute({ ...scope, clientId, execute: 'db.object.read', filter: {
            query: { group: 'selected' }, group: { key: 'group', limit: 10 }, limit: 0
        } }, { send: false })
        assert.equal(grouped.success, true, grouped.error?.join('; '))
        assert.equal(Object.hasOwn(grouped, 'awareness'), false)
        await settleFrom(3)
        assert.deepEqual(addressesSince(3), [
            { storage: 'dev', database: 'app', array: 'items', object: 'client-leaf-a', ...holder },
            { storage: 'dev', database: 'app', object: created.object[0].parent, ...holder },
            { storage: 'dev', database: 'app', array: 'items', object: 'client-leaf-b', ...holder }
        ])

        const upsertCreate = await db.execute({ ...scope, clientId, execute: 'db.object.update', upsert: true,
            object: { uuid: 'client-upsert-leaf', value: 3 } }, { send: false })
        assert.equal(upsertCreate.success, true, upsertCreate.error?.join('; '))
        await settleFrom(6)
        assert.deepEqual(addressesSince(6), [{ storage: 'dev', database: 'app', array: 'items', ...holder }])
        const upsertSproutRows = await getRegistration({ storage: 'dev', database: 'app', array: 'items' })
        assert.equal(upsertSproutRows.length, 1)
        assert.equal(upsertSproutRows[0].uuid, sproutUuid)

        const upsertUpdate = await db.execute({ ...scope, clientId, execute: 'db.object.update', upsert: true,
            object: { uuid: 'client-upsert-leaf', value: 4 } }, { send: false })
        assert.equal(upsertUpdate.success, true, upsertUpdate.error?.join('; '))
        await settleFrom(7)
        assert.deepEqual(addressesSince(7), [{ storage: 'dev', database: 'app', array: 'items', object: 'client-upsert-leaf', ...holder }])
        const leafRows = await getRegistration({ storage: 'dev', database: 'app', array: 'items', object: 'client-upsert-leaf' })
        assert.equal(leafRows.length, 1)
        const leafRegistrationUuid = leafRows[0].uuid

        const multi = await db.execute({ ...scope, clientId, execute: 'db.object.update',
            filter: { query: { group: 'selected' }, limit: 0 }, object: { selected: true } }, { send: false })
        assert.equal(multi.success, true, multi.error?.join('; '))
        await settleFrom(8)
        assert.deepEqual(addressesSince(8), [
            { storage: 'dev', database: 'app', array: 'items', object: 'client-leaf-a', ...holder },
            { storage: 'dev', database: 'app', array: 'items', object: 'client-leaf-b', ...holder }
        ])

        const leafUpdate = await db.execute({ ...scope, clientId, execute: 'db.object.update',
            object: { uuid: 'client-leaf-a', value: 5 } }, { send: false })
        assert.equal(leafUpdate.success, true, leafUpdate.error?.join('; '))
        await settleFrom(10)
        assert.deepEqual(addressesSince(10), [{ storage: 'dev', database: 'app', array: 'items', object: 'client-leaf-a', ...holder }])

        const deleted = await db.execute({ ...scope, clientId, execute: 'db.object.delete',
            object: { uuid: 'client-upsert-leaf' } }, { send: false })
        assert.equal(deleted.success, true, deleted.error?.join('; '))
        await settleFrom(11)
        assert.deepEqual(addressesSince(11), [{ storage: 'dev', database: 'app', array: 'items', object: 'client-upsert-leaf', ...holder }])
        const stableLeafRows = await getRegistration({ storage: 'dev', database: 'app', array: 'items', object: 'client-upsert-leaf' })
        assert.equal(stableLeafRows.length, 1)
        assert.equal(stableLeafRows[0].uuid, leafRegistrationUuid)
        for (const row of [...sproutRows, ...leafRows, ...stableLeafRows])
            for (const key of ['resourceId', 'seed', 'kind', 'path']) assert.equal(Object.hasOwn(row, key), false)
    } finally {
        await db.trees.close()
    }
})

test('client registration follows accepted mutation outcomes in partially unsuccessful batches', async () => {
    const sent = []
    const server = new EventEmitter()
    Object.assign(server, { id: 'client-eligibility-server', workerId: 0,
        send: async payload => { sent.push(payload) } })
    const db = await DB.init(server, { prompt: false, persistence: false })
    const calls = observeClientRegistrations(db)
    const scope = { organizationId: 'client-eligibility-org', storage: 'dev', database: 'app', array: 'items' }
    try {
        const internal = await db.execute({ ...scope, execute: 'db.object.create', object: { uuid: 'internal-record' } }, { send: false })
        assert.equal(internal.success, true)
        const peer = await db.execute({ ...scope, clientId: 'browser-client', serverId: 'peer-server', workerId: 3,
            execute: 'db.object.create', object: { uuid: 'peer-record' } }, { send: false })
        assert.equal(peer.success, true)
        const awareness = await db.execute({ organizationId: scope.organizationId, clientId: 'browser-client',
            storage: 'system', database: 'awareness', array: 'objects', execute: 'db.object.create',
            object: { uuid: 'awareness-record' } }, { send: false })
        assert.equal(awareness.success, true, awareness.error?.join('; '))
        const failed = await db.execute({ ...scope, clientId: 'browser-client', execute: 'db.object.create',
            object: { uuid: 'internal-record' } }, { send: false })
        assert.equal(failed.success, false)
        const position = await db.execute({ ...scope, clientId: 'browser-client', execute: 'db.object.read',
            filter: { position: { 'internal-record': null }, limit: 0 } }, { send: false })
        assert.equal(position.success, true, position.error?.join('; '))
        assert.equal(calls.length, 0)

        await db.execute({ ...scope, execute: 'db.object.create', object: [
            { uuid: 'partial-client-a', value: 1 }, { uuid: 'partial-client-b', value: 1 }
        ] }, { send: false })
        const beforePartial = sent.length
        const partial = await db.execute({ ...scope, clientId: 'browser-client', execute: 'db.object.update', object: [
            { uuid: 'partial-client-a', value: 2 },
            { uuid: 'partial-client-b', $update: { $set: { uuid: 'forbidden' } } }
        ] })
        assert.equal(partial.success, false)
        assert.equal(Object.hasOwn(partial, 'awareness'), false)
        await settleClientRegistrations(calls)
        assert.equal(calls.length, 1)
        assert.deepEqual(calls[0].request.object, {
            storage: 'dev', database: 'app', array: 'items', object: 'partial-client-a',
            clientId: 'browser-client', serverId: server.id, workerId: 0
        })
        assert.equal(calls[0].request.upsert, true)
        assert.equal(calls[0].request.awaitIndex, true)
        assert.deepEqual(calls[0].options, { send: false })
        const dispatched = sent.slice(beforePartial).find(payload => payload.execute === 'db.object.update')
        assert.ok(dispatched)
        assert.deepEqual(dispatched.$update.map(record => record.uuid), ['partial-client-a'])

        const beforeRejected = calls.length
        const rejected = await db.execute({ ...scope, clientId: 'browser-client', execute: 'db.object.update',
            object: { uuid: 'partial-client-b', $update: { $set: { uuid: 'still-forbidden' } } } })
        assert.equal(rejected.success, false)
        await settleClientRegistrations(calls, beforeRejected)
        assert.equal(calls.length, beforeRejected)
    } finally {
        await db.trees.close()
    }
})

test('client registrations remain organization-scoped for the same process and resource address', async () => {
    const server = new EventEmitter()
    Object.assign(server, { id: 'client-org-server', workerId: 0 })
    const db = await DB.init(server, { prompt: false, persistence: false })
    const calls = observeClientRegistrations(db)
    const holder = { clientId: 'same-browser', serverId: server.id, workerId: 0 }
    const address = { storage: 'dev', database: 'app', array: 'items' }
    try {
        for (const organizationId of ['client-org-one', 'client-org-two']) {
            const result = await db.execute({ ...address, organizationId, clientId: holder.clientId,
                execute: 'db.object.create', object: { uuid: `${organizationId}-leaf` } }, { send: false })
            assert.equal(result.success, true, result.error?.join('; '))
        }
        await settleClientRegistrations(calls)
        const first = await readClientRegistrations(db, 'client-org-one', exactClientQuery(address, holder))
        const second = await readClientRegistrations(db, 'client-org-two', exactClientQuery(address, holder))
        assert.equal(first.object.length, 1)
        assert.equal(second.object.length, 1)
        assert.notEqual(first.object[0].uuid, second.object[0].uuid)
    } finally {
        await db.trees.close()
    }
})

test('clientDisconnected removes only matching client and process registrations', async () => {
    const server = new EventEmitter()
    Object.assign(server, { id: 'disconnect-server', workerId: 0, clusterId: 'disconnect-cluster' })
    const db = await DB.init(server, { prompt: false, persistence: false })
    const organizationId = 'disconnect-org'
    const otherOrganizationId = 'disconnect-other-org'
    const matchingAddress = { storage: 'dev', database: 'app', array: 'items', object: 'matching-leaf' }
    const records = [
        { uuid: 'disconnect-match', ...matchingAddress, clientId: 'disconnect-client', serverId: server.id,
            clusterId: server.clusterId, workerId: 0 },
        { uuid: 'disconnect-other-client', ...matchingAddress, clientId: 'other-client', serverId: server.id,
            clusterId: server.clusterId, workerId: 0 },
        { uuid: 'disconnect-other-worker', ...matchingAddress, clientId: 'disconnect-client', serverId: server.id,
            clusterId: server.clusterId, workerId: 1 },
        { uuid: 'disconnect-other-server', ...matchingAddress, clientId: 'disconnect-client', serverId: 'other-server',
            clusterId: server.clusterId, workerId: 0 },
        { uuid: 'disconnect-other-cluster', ...matchingAddress, clientId: 'disconnect-client', serverId: server.id,
            clusterId: 'other-cluster', workerId: 0 },
        { uuid: 'disconnect-absent-cluster', ...matchingAddress, clientId: 'disconnect-client', serverId: server.id,
            workerId: 0 },
        { uuid: 'disconnect-other-org', ...matchingAddress, clientId: 'disconnect-client', serverId: server.id,
            clusterId: server.clusterId, workerId: 0 }
    ]
    try {
        assert.equal(server.listenerCount('clientDisconnected'), 1)
        for (const [org, record] of records.map((record, index) => [index === records.length - 1 ? otherOrganizationId : organizationId, record])) {
            const result = await db.execute({ organizationId: org, storage: 'system', database: 'awareness', array: 'objects',
                execute: 'db.object.create', awaitIndex: true, object: record }, { send: false })
            assert.equal(result.success, true, result.error?.join('; '))
        }

        const runtime = databaseRuntimes.get(db)
        const execute = runtime.execute.bind(runtime)
        let cleanup
        runtime.execute = (request, options) => {
            const result = execute(request, options)
            if (request.execute === 'db.object.delete' && request.storage === 'system' &&
                request.database === 'awareness' && request.array === 'objects' &&
                request.filter?.query?.clientId === 'disconnect-client') cleanup = { request: structuredClone(request), result }
            return result
        }
        server.emit('clientDisconnected', { organizationId, clientId: 'disconnect-client', serverId: server.id,
            workerId: 0, clusterId: server.clusterId })
        assert.ok(cleanup)
        assert.deepEqual(cleanup.request.filter.query, {
            clientId: 'disconnect-client', serverId: server.id, workerId: 0, clusterId: server.clusterId
        })
        const removed = await cleanup.result
        assert.equal(removed.success, true, removed.error?.join('; '))

        const remaining = await db.execute({ organizationId, storage: 'system', database: 'awareness', array: 'objects',
            execute: 'db.object.read', object: records.slice(0, -1).map(({ uuid }) => ({ uuid })) }, { send: false })
        assert.equal(remaining.success, true, remaining.error?.join('; '))
        assert.deepEqual(remaining.object.map(record => record.uuid).sort(), [
            'disconnect-absent-cluster', 'disconnect-other-client', 'disconnect-other-cluster',
            'disconnect-other-server', 'disconnect-other-worker'
        ])
        const otherOrg = await db.execute({ organizationId: otherOrganizationId, storage: 'system', database: 'awareness', array: 'objects',
            execute: 'db.object.read', object: { uuid: 'disconnect-other-org' } }, { send: false })
        assert.equal(otherOrg.object.length, 1)
    } finally {
        await db.trees.close()
    }
})
