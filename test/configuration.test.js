import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import DB from '../src/server/index.js'
import { databaseRuntimes } from '../src/server/context.js'
import { MemoryDisk } from '../test-support/memory-disk.mjs'
import { waitForIndex } from './benchmarks/shared/wait-for-index.mjs'

test('configuration sources merge by precedence into the live DB configuration object', async () => {
    const server = new EventEmitter()
    server.id = 'configuration-node'
    server.organizationId = 'configuration-org'
    let liveConfig
    server.config = {
        async get() { return { 'harvest.startAt': 70, 'capacity.rejectAt': 90,
            seeds: { object: {}, ignored: { parent: 'object' } } } },
        async query() {
            liveConfig = server.db.config
            assert.equal(server.db.config, liveConfig)
            assert.equal(server.listenerCount('telemetry'), 0)
            return { 'harvest.startAt': 65, 'capacity.rejectAt': 88 }
        }
    }
    const db = await DB.init(server, { persistence: false,
        config: { harvest: { enabled: false, startAt: 68, stopAt: 45 }, capacity: { enabled: true, rejectAt: 89, resumeAt: 81 } },
        seeds: { object: {} } })
    try {
        assert.equal(db.config, liveConfig)
        assert.equal(db.config.harvest.enabled, false)
        assert.equal(db.config.harvest.startAt, 65)
        assert.equal(db.config.harvest.stopAt, 45)
        assert.equal(db.config.capacity.rejectAt, 88)
        assert.equal(db.config.capacity.resumeAt, 81)
        assert.deepEqual(Object.keys(db.config.seeds), ['object'])
        assert.equal(databaseRuntimes.get(db).trees.options.config(), liveConfig)
        assert.equal(server.listenerCount('telemetry'), 1)
    } finally { await db.trees.close(); await db.persistence?.idle() }
})

test('partial nested persistence and capacity policies retain default sibling values', async () => {
    const db = await DB.init({}, { persistence: false, seeds: { object: {} }, config: {
        persistence: { path: 'custom/data' }, branch: { bytes: 4096 }, root: { length: 256 }
    } })
    try {
        assert.deepEqual(db.config.persistence, { enabled: true, path: 'custom/data' })
        assert.deepEqual(db.config.branch, { length: 1024, bytes: 4096 })
        assert.deepEqual(db.config.root, { length: 256, bytes: 0 })
        const created = await db.execute({ organizationId: 'partial-policy-org', storage: 'test', database: 'app',
            array: 'items', execute: 'object.create', object: { value: 1 } })
        assert.equal(created.success, true, created.error?.join('; '))
        await waitForIndex(databaseRuntimes.get(db))
        const organization = await db.organizations.get('partial-policy-org')
        const tree = [...databaseRuntimes.get(db).trees.organizations.get('partial-policy-org').trees.values()][0]
        assert.deepEqual(tree.config.branch, db.config.branch)
        assert.deepEqual(tree.config.root, db.config.root)
        assert.equal(organization.uuid, 'partial-policy-org')
    } finally { await db.trees.close() }
})

test('disk-first waits for the local leaf write and persistence drains after tree eviction', async () => {
    const persistence = new MemoryDisk()
    let idleCount = 0
    persistence.idle = async () => { idleCount++ }
    const db = await DB.init({}, { persistence, mode: 'disk-first', seeds: { object: {} } })
    const response = await db.execute({ organizationId: 'disk-first-org', storage: 'test', database: 'app',
        array: 'items', execute: 'object.create', object: { value: 1 } })
    assert.equal(response.success, true)
    assert.ok(persistence.events.some(event => event.endsWith('-write')), persistence.events.join(', '))
    assert.equal(idleCount, 0)
    await db.trees.close()
    await db.persistence?.idle()
    assert.equal(idleCount, 1)
})

test('failed post-organization configuration discovery drains persistence and registers no listeners', async () => {
    const server = new EventEmitter()
    server.id = 'failed-configuration-node'
    server.organizationId = 'failed-configuration-org'
    const previousDb = { previous: true }
    server.db = previousDb
    server.config = { async get() {}, async query() { return { 'capacity.resumeAt': 90 } } }
    let idleCount = 0
    const persistence = { async execute() {}, async idle() { idleCount++ } }
    await assert.rejects(DB.init(server, { persistence }), /capacity requires/)
    assert.equal(idleCount, 1)
    assert.equal(server.db, previousDb)
    assert.equal(server.listenerCount('telemetry'), 0)
    assert.equal(server.eventNames().some(event => String(event).startsWith('$startsWith')) , false)
})

test('configuration-time runtime failures drain the initialized persistence once', async () => {
    let idleCount = 0
    const persistence = { async execute() {}, async idle() { idleCount++ } }
    await assert.rejects(DB.init({}, { persistence, mode: 'unsupported' }), /Unsupported database mode/)
    assert.equal(idleCount, 1)
})
