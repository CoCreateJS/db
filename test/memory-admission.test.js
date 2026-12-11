import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import DB from '../src/server/index.js'
import { databaseRuntimes } from '../src/server/context.js'
import { MemoryDisk } from '../test-support/memory-disk.mjs'
import { waitForCondition, waitForIndex, waitForIdle } from './benchmarks/shared/wait-for-index.mjs'

const request = (method, object, organizationId = 'capacity') => ({ organizationId, storage: 'test', database: 'app', array: 'items', execute: `object.${method}`, object })

async function fixture({ persistence = new MemoryDisk(), memory, background = false } = {}) {
    const server = new EventEmitter()
    server.id = 'capacity-node'
    const totalMemory = 1000, availableMemoryAtStart = 800
    const db = await DB.init(server, { prompt: false, persistence, memory, roots: { object: {} },
        memoryBaselineBytes: availableMemoryAtStart })
    const runtime = databaseRuntimes.get(db)
    // Isolate per-request admission from the separately tested background cycles.
    if (!background) runtime.trees.scheduleHarvest = () => {}
    let timestamp = 0, release, held = false
    const gate = new Promise(resolve => { release = resolve })
    if (persistence) {
        const access = persistence.access.bind(persistence)
        persistence.access = async message => {
            if (held && message.operation === 'write') await gate
            return access(message)
        }
    }
    return { db, runtime, persistence,
        sample(usedBaselinePercent) {
            const available = availableMemoryAtStart * (1 - usedBaselinePercent / 100)
            const max = (totalMemory - available) / totalMemory * 100
            server.emit('telemetry', { data: { serverId: server.id, workerId: 1, timestamp: ++timestamp,
                memory: { total: totalMemory, available, max } } })
        },
        hold() { held = true },
        release() { held = false; release() },
        async close() { held = false; release(); await runtime.close(); await persistence?.idle?.() }
    }
}

test('rejection uses rejectAt for all CRUD, independently of queue state or harvesting', async () => {
    const f = await fixture(), { db, runtime, persistence } = f
    try {
        const seed = await db.execute(request('create', { value: 1 }))
        assert.equal(seed.success, true)
        const [first] = seed.object
        await waitForIdle(runtime)
        f.hold()
        assert.equal((await db.execute(request('update', { uuid: first.uuid, value: 3 }))).success, true)
        await waitForIndex(runtime)
        const primary = [...runtime.trees.organizations.get('capacity').trees.keys()][0]
        assert.ok(persistence.queue[primary])
        f.sample(75)
        assert.equal((await db.execute(request('create', { value: 'queued' }))).success, true, 'no eligible Tree is required below rejectAt')
        await waitForIndex(runtime)
        f.sample(85)
        for (const method of ['create', 'read', 'update', 'delete']) {
            const input = request(method, method === 'create' ? { value: 'rejected' } : { uuid: first.uuid, value: 4 })
            const rejected = await db.execute(input)
            assert.equal(rejected.success, false, method)
            assert.deepEqual(rejected.error, ['Memory capacity exceeded'])
            assert.equal(rejected.errorCode, 'DB_CAPACITY_EXCEEDED')
            assert.equal(rejected.retryable, true)
            assert.deepEqual(rejected.capacity, { usedPercent: 85, thresholdPercent: 85 })
            assert.deepEqual(rejected.object, input.object)
            if (method === 'create') assert.equal(input.object.uuid, undefined)
        }
        assert.equal(runtime.memory.treesHarvested, 0)
        f.release()
        await waitForIdle(runtime)
        assert.equal((await db.execute(request('create', { value: 'still-rejected' }))).success, false, 'eligible Trees do not override rejectAt')
        f.sample(80.1)
        assert.equal((await db.execute(request('read', { uuid: first.uuid }))).success, false, 'rejection persists below rejectAt until resumeAt')
        f.sample(80)
        assert.equal(runtime.memory.harvesting, true)
        assert.equal((await db.execute(request('read', { uuid: first.uuid }))).object[0].value, 3)
        assert.equal((await db.execute(request('create', { value: 'accepted' }))).success, true)
        assert.equal((await db.execute(request('update', { uuid: first.uuid, value: 4 }))).success, true)
        assert.equal((await db.execute(request('delete', { uuid: first.uuid }))).success, true)
        assert.equal(runtime.memory.treesHarvested, 0, 'admission never invokes harvesting')
    } finally { await f.close() }
})

test('background LFU remains independent and skips active Trees while CRUD is rejected', async () => {
    const f = await fixture({ background: true }), { db, runtime } = f
    let protectedTree
    try {
        for (const id of ['busy', 'cold', 'hot']) assert.equal((await db.execute(request('create', { value: id }, id))).success, true)
        await waitForIdle(runtime)
        protectedTree = [...runtime.trees.organizations.get('busy').trees.values()][0]
        protectedTree.weight = 0
        protectedTree.active++
        const cold = [...runtime.trees.organizations.get('cold').trees.values()][0]
        cold.weight = 5
        const hot = [...runtime.trees.organizations.get('hot').trees.values()][0]
        hot.weight = 100
        f.sample(95)
        const created = await db.execute(request('create', { value: 'incoming' }, 'incoming'))
        assert.equal(created.success, false)
        assert.equal(runtime.trees.organizations.has('incoming'), false, 'rejection precedes organization routing')
        await waitForCondition(() => runtime.trees.organizations.get('cold').trees.size === 0)
        assert.equal(runtime.trees.organizations.get('busy').trees.get(protectedTree.uuid), protectedTree)
        await runtime.trees.harvestQueue
        assert.equal(runtime.trees.organizations.get('hot').trees.size, 0)
        assert.equal(runtime.memory.treesHarvested, 2)
        assert.equal(runtime.trees.scheduled, false, 'harvesting finishes when only protected Trees remain')
    } finally { if (protectedTree) protectedTree.active--; await f.close() }
})

test('custom reject/resume hysteresis follows telemetry crossings independently of harvesting', async () => {
    const f = await fixture({ memory: { harvestAt: 80, retainAt: 40, rejectAt: 92, resumeAt: 86 } }), { db, runtime } = f
    try {
        await db.execute(request('create', { value: 1 }))
        await waitForIdle(runtime)
        f.hold()
        f.sample(91.9)
        assert.equal((await db.execute(request('read', {}))).success, true, 'the band permits requests before rejection starts')
        f.sample(92)
        f.sample(91.9) // Crossing rejectAt is remembered even without a request at that instant.
        // Pin the Tree while its independent work is in progress.
        const tree = [...runtime.trees.organizations.get('capacity').trees.values()][0]
        tree.active++
        try {
            assert.equal((await db.execute(request('create', { value: 'high' }))).success, false)
            assert.equal((await db.execute({ ...request('update', { uuid: 'missing', value: 1 }), upsert: true })).success, false)
            f.sample(86.1)
            assert.equal((await db.execute(request('read', {}))).success, false)
            f.sample(86)
            assert.equal(runtime.memory.harvesting, true)
            assert.equal((await db.execute(request('create', { value: 'below' }))).success, true)
            f.sample(91.9)
            assert.equal((await db.execute(request('read', {}))).success, true, 'acceptance persists in the band after resuming')
            f.sample(92)
            assert.equal((await db.execute(request('create', { value: 'high-again' }))).success, false)
        } finally { tree.active-- }
    } finally { await f.close() }
})

test('memory-only admission and LFU harvesting retain their existing behavior under pressure', async () => {
    const f = await fixture({ persistence: false }), { db, runtime } = f
    try {
        f.sample(100)
        const created = await db.execute(request('create', { value: 1 }))
        assert.equal(created.success, true)
        await waitForIndex(runtime)
        const tree = [...runtime.trees.organizations.get('capacity').trees.values()][0]
        tree.active++
        try { assert.equal((await db.execute(request('create', { value: 2 }))).success, true) }
        finally { tree.active-- }
        await waitForIndex(runtime)
        assert.deepEqual(await runtime.trees.harvest({ limit: 1 }), { count: 1 })
    } finally { await f.close() }
})

test('an admitted CRUD operation, indexing and persistence complete during rejection', async () => {
    const f = await fixture(), { db, runtime } = f
    let release
    try {
        const leaf = (await db.execute(request('create', { value: 1 }))).object[0]
        await waitForIdle(runtime)
        const tree = [...runtime.trees.organizations.get('capacity').trees.values()][0]
        const execute = tree.execute
        let entered
        const started = new Promise(resolve => { entered = resolve })
        const gate = new Promise(resolve => { release = resolve })
        tree.execute = async function (payload) { entered(); await gate; return execute.call(this, payload) }
        const pending = db.execute(request('update', { uuid: leaf.uuid, value: 2 }))
        await started
        f.sample(95)
        assert.equal((await db.execute(request('read', { uuid: leaf.uuid }))).success, false)
        release()
        assert.equal((await pending).success, true)
        await waitForIdle(runtime)
        assert.equal(runtime.pendingIndexCount, 0)
        assert.equal(runtime.pendingPersistenceCount, 0)
        assert.equal(JSON.parse(f.persistence.readLeaf(leaf.uuid)).object.value, 2)
        f.sample(80)
        assert.equal((await db.execute(request('read', { uuid: leaf.uuid }))).object[0].value, 2)
    } finally { release?.(); await f.close() }
})

test('reject/resume configuration validates percentages and threshold ordering at initialization', async () => {
    for (const rejectAt of [-1, 101, NaN, Infinity, '95', null])
        await assert.rejects(DB.init({}, { prompt: false, persistence: false, memory: { rejectAt } }), /rejectAt/)
    for (const resumeAt of [-1, 90, 91, NaN, Infinity, '85', null])
        await assert.rejects(DB.init({}, { prompt: false, persistence: false, memory: { resumeAt } }), /resumeAt/)
    await assert.rejects(DB.init({}, { prompt: false, persistence: false, memory: { rejectAt: 80 } }), /resumeAt/)
})
