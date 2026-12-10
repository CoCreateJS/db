import test from 'node:test'
import assert from 'node:assert/strict'
import DB from '../test-support/database.mjs'
import { waitForIdle } from './benchmarks/shared/wait-for-index.mjs'
import { MemoryDisk } from '../test-support/memory-disk.mjs'

test('CRUD registration records local server and worker through ordinary object CRUD', async () => {
    const propagated = []
    const db = await DB({ id: 'server-a', clusterId: 'cluster-a', workerId: 3, send: async value => { propagated.push(value); return value } },
        { persistence: false })
    try {
        const result = await db.send({ organizationId: 'org', storage: 'main', database: 'app', array: 'items',
            execute: 'db.object.create', object: { uuid: 'item-a', value: 1 } })
        assert.equal(result.success, true, result.error?.join('; '))
        const registration = propagated.find(value => value.execute === 'db.object.create' &&
            value.object?.some(item => item.uuid === 'awareness-server-a-item-a'))
        assert.ok(registration)
        assert.deepEqual(registration.object[0].workers, [3])
        assert.equal(registration.object[0].serverId, 'server-a')
        assert.equal(registration.object[0].clusterId, 'cluster-a')
        assert.equal(registration.object[0].leafId, 'item-a')
        await waitForIdle(db)
        const awarenessArray = await db.send({ organizationId: 'org', storage: 'main', database: 'app',
            execute: 'db.array.read', filter: { query: { name: 'awareness' }, limit: 1 } })
        assert.equal(awarenessArray.success, true, awarenessArray.error?.join('; '))
        assert.equal(awarenessArray.array[0].name, 'awareness')
        const awarenessRecords = await db.send({ organizationId: 'org', storage: 'main', database: 'app',
            array: { uuid: awarenessArray.array[0].uuid }, execute: 'db.object.read',
            filter: { query: { leafId: 'item-a' }, limit: 0 } })
        assert.equal(awarenessRecords.object[0].serverId, 'server-a')
        const propagationCount = propagated.length
        await db.send({ organizationId: 'org', storage: 'main', database: 'app', array: 'items',
            execute: 'db.object.read', object: { uuid: 'item-a' } })
        assert.equal(propagated.length, propagationCount, 'a known location is not propagated again on each read')
        const deleted = await db.send({ organizationId: 'org', storage: 'main', database: 'app', array: 'items',
            execute: 'db.object.delete', object: { uuid: 'item-a' } })
        assert.equal(deleted.success, true, deleted.error?.join('; '))
        assert.ok(propagated.some(value => value.execute === 'db.object.delete' &&
            value.object?.some(item => item.uuid === 'awareness-server-a-item-a')))
    } finally { await db.close() }
})

test('a direct UUID miss acquires from the bootstrap broadcast and restores through CRUD', async () => {
    const snapshot = { uuid: 'remote-item', value: 'restored', _tree: 'object', parent: 'remote-array', _id: 'remote-id' }
    const sent = []
    const persistence = new MemoryDisk()
    const db = await DB({ id: 'server-b', send: async value => {
        sent.push(value)
        if (value.broadcast && value.execute === 'db.object.read') return { ...value, object: [snapshot], success: true }
        return value
    } }, { persistence })
    try {
        const result = await db.send({ organizationId: 'org', storage: 'main', database: 'app', array: 'items',
            execute: 'db.object.read', object: { uuid: snapshot.uuid } })
        assert.equal(result.success, true, result.error?.join('; '))
        assert.equal(result.object[0].uuid, snapshot.uuid)
        assert.equal(result.object[0].value, snapshot.value)
        assert.equal(result.object[0]._id, snapshot._id)
        assert.ok(sent.some(value => value.broadcast && value._dbAcquire === true))
        assert.ok(sent.some(value => value.execute === 'db.object.create' &&
            value.object?.some(item => item.uuid === 'awareness-server-b-remote-item')))

        await waitForIdle(db)
        assert.equal(persistence.hasLeaf(snapshot.uuid), true)
        assert.equal(JSON.parse(persistence.readLeaf(snapshot.uuid)).object._id, snapshot._id)
        assert.equal(persistence.hasLeaf('awareness-server-b-remote-item'), false)
        const awarenessRecord = sent.find(value => Array.isArray(value.object) &&
            value.object.some(item => item.uuid === 'awareness-server-b-remote-item'))
        assert.equal('clusterId' in awarenessRecord.object[0], false)
        assert.equal(persistence.hasLeaf(awarenessRecord.object[0].parent), false)
    } finally { if (db) await db.close() }
})
