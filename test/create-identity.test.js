import test from 'node:test'
import assert from 'node:assert/strict'
import DB, { Tree } from '../src/index.js'
import { databaseRuntimes } from '../src/runtime.js'
import { createManager } from '../src/tree/manager.js'
import { createConfiguration } from '../src/runtime.js'
import { treeContexts } from '../src/tree/internal.js'
import { MemoryDisk } from '../test-support/memory-disk.mjs'
import { waitForIndex, waitForIdle } from './benchmarks/shared/wait-for-index.mjs'

const scope = { organization_id: 'identity-org', storage: 'main', database: 'app', array: 'items' }
const tick = () => new Promise(resolve => setImmediate(resolve))

test('generated UUID creates and null-UUID upserts make no persistence existence requests', async () => {
    const persistence = new MemoryDisk(), tree = new Tree()
    const execute = persistence.execute.bind(persistence)
    let checks = 0
    persistence.execute = request => {
        if (request.operation === 'has' && request.kind === 'leaf') { checks++; throw Error('Generated UUID must not be checked') }
        return execute(request)
    }
    tree.persistence = persistence
    await tree.init({ uuid: 'primary', roots: { object: {} } })
    try {
        const created = await tree.execute({ method: 'object.create', object: [{ value: 1 }, { uuid: null, value: 2 }] })
        assert.equal(created.success, true, created.error?.join('; '))
        const upsert = await tree.execute({ method: 'object.update', upsert: true, object: { uuid: null, value: 3 } })
        assert.equal(upsert.success, true, upsert.error?.join('; '))
        for (const leaf of [...created.object, ...upsert.object]) assert.match(leaf.uuid, /^[a-f0-9]{32}$/)
        assert.equal(new Set([...created.object, ...upsert.object].map(leaf => leaf.uuid)).size, 3)
        assert.equal(checks, 0)
    } finally { await tree.close(); await persistence.idle() }
})

async function managerFixture() {
    let checks = 0
    const stored = new Set()
    class Leaves extends Map { async has(id) { checks++; return stored.has(id) } }
    const persistence = { queue: Object.create(null), execute(request) { return request } }
    const db = { config: createConfiguration({ roots: { object: {} }, parent: 'primary' }), leaves: new Leaves(), tree: new Map() }
    const manager = await createManager({ db, owner: { uuid: 'primary', active: 0, weight: 0, persistence } })
    return { db, manager, persistence, stored, get checks() { return checks },
        get pendingIndexCount() { return manager.pendingIndex.size } }
}

test('a restored leaf without _id does not block creation of generated identities', async () => {
    const { manager } = await managerFixture()
    try {
        manager.restoreLeaf({ uuid: 'legacy', root: 'object', parent: 'primary' })
        const omitted = await manager.create('object', { value: 1 })
        const nullable = await manager.create('object', { _id: null, value: 2 })
        assert.equal(typeof omitted._id, 'string')
        assert.equal(typeof nullable._id, 'string')
        assert.notEqual(omitted._id, nullable._id)
    } finally { await manager.close() }
})

test('resident leaves, resident UUID index entries and queued writes protect supplied UUIDs without storage access', async () => {
    const fixture = await managerFixture(), { db, manager, persistence } = fixture
    try {
        const leaf = await manager.create('object', { uuid: 'indexed', _id: 'existing', value: 1 })
        await waitForIndex(fixture)
        const before = fixture.checks
        assert.equal(await manager.hasLeaf(leaf.uuid), true)
        db.leaves.delete(leaf.uuid) // A cached index can outlive its document payload.
        assert.equal(await manager.hasLeaf(leaf.uuid), true)
        await assert.rejects(manager.create('object', { uuid: leaf.uuid, _id: 'different' }), /already exists/)
        assert.equal(fixture.checks, before)
        persistence.queue.primary = { leaves: { pending: { operation: 'write' } } }
        assert.equal(await manager.hasLeaf('pending'), true)
        await assert.rejects(manager.create('object', { uuid: 'pending', _id: 'another' }), /already exists/)
        assert.equal(fixture.checks, before)
        persistence.queue.primary.leaves.pending = { operation: 'delete' }
        assert.equal(await manager.hasLeaf('pending'), false)
        assert.equal(fixture.checks, before)
        // A cached-index miss is not proof of absence in the rest of persistence.
        fixture.stored.add('cold')
        assert.equal(await manager.hasLeaf('cold'), true)
        assert.equal(fixture.checks, before + 1)
    } finally { await manager.close() }
})

test('an external UUID existence check is awaited, while generated creation proceeds independently', async () => {
    const persistence = new MemoryDisk()
    const access = persistence.access.bind(persistence)
    let entered, release, complete = false
    const started = new Promise(resolve => { entered = resolve })
    const hold = new Promise(resolve => { release = resolve })
    persistence.access = async request => {
        if (request.kind === 'leaf' && request.operation === 'has') { entered(); await hold }
        return access(request)
    }
    const db = await DB.init({}, { prompt: false, persistence })
    const runtime = databaseRuntimes.get(db)
    try {
        const supplied = db.send({ ...scope, method: 'object.create', object: { uuid: 'external' } }).then(result => { complete = true; return result })
        await started
        await tick()
        assert.equal(complete, false)
        const generated = await db.send({ ...scope, method: 'object.create', object: { value: 'generated' } })
        assert.equal(generated.success, true, generated.error?.join('; '))
        assert.equal(complete, false)
        release()
        assert.equal((await supplied).success, true)
    } finally { release(); await runtime.close(); await persistence.idle() }
})

test('a cold duplicate UUID in another primary still checks storage and is rejected', async () => {
    const persistence = new MemoryDisk(), db = await DB.init({}, { prompt: false, persistence })
    const runtime = databaseRuntimes.get(db)
    try {
        const created = await db.send({ ...scope, method: 'object.create', object: { uuid: 'cold-duplicate', _id: 'first' } })
        assert.equal(created.success, true)
        await waitForIdle(runtime)
        await databaseRuntimes.get(db).trees.harvest({ organization_id: scope.organization_id })
        persistence.events.length = 0
        const duplicate = await db.send({ ...scope, array: 'other', method: 'object.create', object: { uuid: 'cold-duplicate', _id: 'second' } })
        assert.equal(duplicate.success, false)
        assert.ok(persistence.events.includes('leaf-has'))
    } finally { await runtime.close(); await persistence.idle() }
})

test('a known _id duplicate is rejected before a cold index lookup', async () => {
    const persistence = new MemoryDisk()
    let tree = new Tree()
    tree.persistence = persistence
    await tree.init({ uuid: 'primary', roots: { object: {} } })
    const created = await tree.execute({ method: 'object.create', object: { _id: 'known' } })
    const context = treeContexts.get(tree)
    await waitForIdle(context)
    const config = tree.config
    await tree.close()
    await persistence.idle()
    tree = new Tree()
    tree.persistence = persistence
    await tree.init(config)
    try {
        await tree.leaves.get(created.object[0].uuid)
        persistence.events.length = 0
        const duplicate = await tree.execute({ method: 'object.create', object: { _id: 'known' } })
        assert.equal(duplicate.success, false)
        assert.match(duplicate.error[0], /duplicate identity/)
        assert.equal(persistence.events.includes('branch-read'), false)
        assert.equal(persistence.events.includes('leaf-has'), false)
    } finally { await tree.close(); await persistence.idle() }
})
