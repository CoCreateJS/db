import { createStorage } from '../src/server/persistence/core.js'
import { testOrganization } from '../test-support/tree.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import DB from '@cocreate/db'
import { databaseRuntimes } from '../src/server/context.js'
import { treeContexts } from '../src/server/trees/tree/context.js'
import { MemoryDisk } from '../test-support/memory-disk.mjs'
import { waitForCondition, waitForIdle } from './benchmarks/shared/wait-for-index.mjs'

function host() {
    const server = new EventEmitter()
    server.isPrimary = false
    server.isWorker = true
    server.id = 'node-memory-test'
    const total = 1000
    const availableAtStart = 800
    let timestamp = 0
    return { server, memoryBaselineBytes: availableAtStart, sample(usedBaselinePercent) {
        const available = availableAtStart * (1 - usedBaselinePercent / 100)
        const max = (total - available) / total * 100
        server.emit('telemetry', { data: { serverId: server.id, workerId: 1, timestamp: ++timestamp,
            memory: { total, available, max } } })
    } }
}
const initDB = (server, options = {}) => DB.init(server, { prompt: false, memoryBaselineBytes: 800, ...options })
const envelope = { storage: 'test', database: 'app', array: 'items' }
const create = (tree, array = 'items', count = 1) => tree.execute({ ...envelope, array, execute: 'object.create', object: Array.from({ length: count }, (_, score) => ({ score })) })

test('node pressure starts at 75%, removes the locally lowest-weight table, and stops at 50%', async () => {
    const { server, sample } = host()
    const db = await initDB(server, { persistence: new MemoryDisk() })
    const runtime = databaseRuntimes.get(db)
    try {
        const hot = await testOrganization(db, 'hot'), cold = await testOrganization(db, 'cold')
        const hotLeaf = (await create(hot)).object[0], coldLeaf = (await create(cold)).object[0]
        await Promise.all([hot, cold].map(tree => waitForIdle(tree)))
        const hotTree = await hot.getTree(hotLeaf.parent)
        for (let i = 0; i < 20; i++) await hotTree.leaves.get(hotLeaf.uuid)
        // Rank data tables, keeping structural tables hot for this assertion.
        for (const org of [hot, cold]) for (const table of org.trees.values()) if (table.uuid !== hotLeaf.parent && table.uuid !== coldLeaf.parent) table.weight = 100
        const removals = []
        const harvest = runtime.trees.harvest.bind(runtime.trees)
        runtime.trees.harvest = async options => {
            const before = runtime.trees.status().trees
            const result = await harvest(options)
            const remaining = new Set(runtime.trees.status().trees.map(tree => tree.uuid))
            for (const tree of before) if (!remaining.has(tree.uuid)) removals.push({ organization: tree.organizationId, uuid: tree.uuid })
            if (result.count) sample(50)
            return result
        }
        sample(74.9)
        assert.equal(runtime.memory.harvesting, false)
        assert.equal(db.availableMemory, 800)
        assert.equal(runtime.memory.nodeUsedPercent, 74.9)
        assert.equal(runtime.memory.hostUsedPercent, 79.92)
        sample(75)
        await waitForCondition(() => runtime.memory.harvestCycles === 1)
        assert.deepEqual(removals, [{ organization: 'cold', uuid: coldLeaf.parent }])
        assert.equal(runtime.memory.harvesting, false)
        sample(74)
        assert.equal(runtime.memory.harvesting, false, 'recovery requires a fresh 75% crossing')
        assert.equal(await (await hot.getTree(hotLeaf.parent)).leaves.get(hotLeaf.uuid), hotLeaf)
        assert.deepEqual(db.config.memory, { harvestAt: 75, retainAt: 50, rejectAt: 85, resumeAt: 80 })
        assert.equal(hotTree.config.diskFirst, false)
    } finally { await runtime.close() }
})

test('a queued group remains protected through storage, then becomes eligible at the next harvesting cycle', async () => {
    const { server, sample } = host()
    let stored, release
    const started = new Promise(resolve => { stored = resolve })
    const gate = new Promise(resolve => { release = resolve })
    let held = false
    const persistence = new MemoryDisk()
    const accessPersistence = persistence.access.bind(persistence)
    persistence.access = async request => {
        if (!held && request.operation === 'write' && request.kind === 'leaf' && JSON.parse(request.data).object._tree === 'object') {
            held = true
            stored()
            await gate
        }
        return accessPersistence(request)
    }
    const db = await initDB(server, { persistence })
    const runtime = databaseRuntimes.get(db)
    try {
        const tree = await testOrganization(db, 'a')
        const leaf = (await create(tree, 'items', 1030)).object[0]
        await started
        sample(75)
        assert.equal(tree.harvestCandidates.some(candidate => candidate.uuid === leaf.parent), false)
        for (const table of tree.trees.values()) if (table.uuid !== leaf.parent) table.active++
        assert.deepEqual(await tree.harvest({ uuid: leaf.parent }), { count: 0 })
        sample(60)
        assert.equal(runtime.memory.harvesting, true)
        const updated = await tree.execute({ ...envelope, execute: 'object.update', object: { uuid: leaf.uuid, score: 2000 } })
        assert.equal(updated.success, true)
        assert.deepEqual(await tree.harvest({ uuid: leaf.parent }), { count: 0 }, 'an update arriving during storage remains protected')
        const harvest = runtime.trees.harvest.bind(runtime.trees)
        const harvested = []
        runtime.trees.harvest = async options => {
            const before = runtime.trees.status().trees
            const result = await harvest(options)
            if (result.count) {
                const remaining = new Set(runtime.trees.status().trees.map(table => table.uuid))
                for (const table of before) if (!remaining.has(table.uuid)) {
                    assert.equal(table.pendingIndexCount, 0, 'indexing is complete')
                    assert.equal(table.pendingPersistenceCount, 0, 'storage is complete')
                    harvested.push(table.uuid)
                }
                sample(50)
            }
            return result
        }
        release()
        await waitForIdle(tree)
        sample(60)
        await waitForCondition(() => runtime.memory.treesHarvested === 1)
        assert.deepEqual(harvested, [leaf.parent])
        assert.equal(runtime.memory.harvesting, false)
        const reloaded = await tree.execute({ ...envelope, execute: 'object.read', object: { uuid: leaf.uuid } })
        assert.equal(reloaded.success, true)
        assert.equal(reloaded.object[0].score, 2000)
    } finally { release(); await runtime.close() }
})

test('dropping below the low watermark while storage is pending prevents eviction on completion', async () => {
    const { server, sample } = host()
    let release, stored
    const gate = new Promise(resolve => { release = resolve })
    const started = new Promise(resolve => { stored = resolve })
    const persistence = new MemoryDisk()
    const accessPersistence = persistence.access.bind(persistence)
    persistence.access = async request => {
        if (request.operation === 'write' && request.kind === 'leaf') { stored(); await gate }
        return accessPersistence(request)
    }
    const db = await initDB(server, { persistence })
    const runtime = databaseRuntimes.get(db)
    try {
        const tree = await testOrganization(db, 'a')
        const leaf = (await create(tree)).object[0]
        await started
        sample(80)
        sample(50)
        release()
        await waitForIdle(tree)
        assert.equal(await (await tree.getTree(leaf.parent)).leaves.get(leaf.uuid), leaf)
        assert.equal(runtime.memory.treesHarvested, 0)
    } finally { release(); await runtime.close() }
})

test('an absent storage adapter adds no harvesting blocker', async () => {
    const { server, sample } = host()
    const db = await initDB(server, { persistence: false })
    const runtime = databaseRuntimes.get(db)
    try {
        const tree = await testOrganization(db, 'a')
        await create(tree)
        await waitForIdle(tree)
        sample(95)
        await waitForCondition(() => runtime.memory.treesHarvested > 0)
        assert.equal(runtime.memory.harvesting, true)
        assert.equal(runtime.memory.harvestError, undefined)
    } finally { await runtime.close() }
})
