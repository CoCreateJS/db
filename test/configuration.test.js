import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import DB from '../src/server/index.js'
import { databaseRuntimes } from '../src/server/context.js'
import { MemoryDisk } from '../test-support/memory-disk.mjs'

test('configuration sources merge by precedence into the live DB configuration object', async () => {
    const server = new EventEmitter()
    server.id = 'configuration-node'
    server.organizationId = 'configuration-org'
    let liveConfig
    server.config = {
        async get() { return { 'harvest.startAt': 70, 'capacity.rejectAt': 90,
            roots: { object: {}, ignored: { parent: 'object' } } } },
        async query() {
            liveConfig = server.db.config
            assert.equal(server.db.config, liveConfig)
            assert.equal(server.listenerCount('telemetry'), 0)
            return { 'harvest.startAt': 65, 'capacity.rejectAt': 88 }
        }
    }
    const db = await DB.init(server, { persistence: false,
        config: { harvest: { enabled: false, startAt: 68, stopAt: 45 }, capacity: { enabled: true, rejectAt: 89, resumeAt: 81 } },
        roots: { object: {} } })
    try {
        assert.equal(db.config, liveConfig)
        assert.equal(db.config.harvest.enabled, false)
        assert.equal(db.config.harvest.startAt, 65)
        assert.equal(db.config.harvest.stopAt, 45)
        assert.equal(db.config.capacity.rejectAt, 88)
        assert.equal(db.config.capacity.resumeAt, 81)
        assert.deepEqual(Object.keys(db.config.roots), ['object'])
        assert.equal(databaseRuntimes.get(db).trees.options.config(), liveConfig)
        assert.equal(server.listenerCount('telemetry'), 1)
    } finally { await db.persistence?.close(); await db.trees.close() }
})

test('disk-first waits for the local leaf write and persistence closes once before tree shutdown', async () => {
    const persistence = new MemoryDisk()
    let closeCount = 0
    persistence.close = async () => { closeCount++ }
    const db = await DB.init({}, { persistence, mode: 'disk-first', roots: { object: {} } })
    const response = await db.execute({ organizationId: 'disk-first-org', storage: 'test', database: 'app',
        array: 'items', execute: 'object.create', object: { value: 1 } })
    assert.equal(response.success, true)
    assert.ok(persistence.events.some(event => event.endsWith('-write')), persistence.events.join(', '))
    assert.equal(closeCount, 0)
    await db.persistence?.close()
    await db.trees.close()
    assert.equal(closeCount, 1)
})

test('failed post-organization configuration discovery closes persistence and registers no listeners', async () => {
    const server = new EventEmitter()
    server.id = 'failed-configuration-node'
    server.organizationId = 'failed-configuration-org'
    const previousDb = { previous: true }
    server.db = previousDb
    server.config = { async get() {}, async query() { return { 'capacity.resumeAt': 90 } } }
    let closeCount = 0
    const persistence = { async execute() {}, async close() { closeCount++ } }
    await assert.rejects(DB.init(server, { persistence }), /capacity requires/)
    assert.equal(closeCount, 1)
    assert.equal(server.db, previousDb)
    assert.equal(server.listenerCount('telemetry'), 0)
    assert.equal(server.eventNames().some(event => String(event).startsWith('$startsWith')) , false)
})

test('configuration-time runtime failures close the initialized persistence once', async () => {
    let closeCount = 0
    const persistence = { async execute() {}, async close() { closeCount++ } }
    await assert.rejects(DB.init({}, { persistence, mode: 'unsupported' }), /Unsupported database mode/)
    assert.equal(closeCount, 1)
})
