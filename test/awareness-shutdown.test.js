import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import DB from '../src/server/index.js'
import { dbAwareness, initAwareness } from '../src/server/persistence/awareness.js'
import { encode } from '@cocreate/coson'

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
        serverId: 'test-server', clusterId: { $exists: false }, workerId: { $exists: false }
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
        assert.equal(registration.array.name, 'objects')
        assert.equal(registration.organizationId, 'org')
        assert.equal(registration.cluster, undefined)
        assert.equal(registration.server, undefined)
        assert.equal(registration.worker, undefined)
        const address = { ...scope, ...(kind === 'leaf' ? { object: `${kind}-uuid` } : {}) }
        assert.deepEqual(registration.filter.query, {
            ...address,
            ...(kind === 'sprout' ? { object: { $exists: false } } : {}),
            serverId: 'local', clusterId: { $exists: false }, workerId: 0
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
            assert.equal(registered.at(-1).array.name, 'objects')
            assert.equal(registered.at(-1).organizationId, 'org')
            assert.deepEqual(registered.at(-1).filter.query, {
                storage: 'dev', database: 'app', array: 'items',
                ...(kind === 'leaf' ? { object: `${kind}-${operation}` } : { object: { $exists: false } }),
                serverId: 'local-server', clusterId: { $exists: false }, workerId: { $exists: false }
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
