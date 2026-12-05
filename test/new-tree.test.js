import { createStorage } from '../src/server/persistence/core.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { waitForIdle, waitForCondition } from './benchmarks/shared/wait-for-index.mjs'
import { Tree } from '../src/server/index.js'
import { createConfiguration } from '../src/server/configuration.js'
import planQuery from '../src/server/trees/planner.js'
import { createTestTree, inspectTree } from '../test-support/tree.mjs'
import { Branches } from '../src/server/trees/tree/branches.js'
import { Leaves, indexValues } from '../src/server/trees/tree/leaves.js'
import { MemoryDisk } from '../test-support/memory-disk.mjs'

const envelope = { organizationId: 'org', storage: 'test', database: 'app', array: 'items' }

test('Tree initializes through init and exposes no manual flush endpoints', async () => {
    const tree = inspectTree(new Tree())
    assert.equal(typeof tree.init, 'function')
    assert.equal('flushIndex' in tree, false)
    assert.equal('flushLocal' in tree, false)
    assert.equal('flushDisk' in tree, false)
    assert.equal('flushMemory' in tree, false)
    await tree.init({ uuid: 'primary', parent: 'primary', roots: { object: {} }, size: 4, leafSize: 4 })
    assert.equal(tree.config.size, 4)
    assert.equal(tree.config.leafSize, 4)
    await tree.close()
})

test('Tree acknowledges a create batch and indexes the queued leaves in the background', async () => {
    const tree = await createTestTree()
    const inserted = await tree.createLeaves('object', [{ value: 'first' }, { value: 'second' }], envelope)

    assert.equal(inserted.length, 2)
    assert.equal(await tree.leaves.get(inserted[0].uuid), inserted[0])
    assert.ok(tree.pendingIndexCount >= 2)

    await waitForIdle(tree)
    assert.equal(tree.pendingIndexCount, 0)
    const matches = []
    await tree.visitLeaves(async leaf => { if (leaf.value) matches.push(leaf.value) })
    assert.deepEqual(matches.sort(), ['first', 'second'])
})

test('application documents can store root without replacing the internal tree identity', async () => {
    const tree = await createTestTree()
    const [created] = await tree.createLeaves('object', [{ root: 'original-key-uuid', value: 'key' }], envelope)
    assert.equal(created.root, 'original-key-uuid')
    assert.equal(created._tree, 'object')
    await waitForIdle(tree)
    const [read] = (await tree.execute({ execute: 'object.read', object: { uuid: created.uuid } })).object
    assert.equal(read.root, 'original-key-uuid')
    assert.equal(read._tree, 'object')
})

test('targeted concurrent session paths preserve other clients and user fields', async () => {
    const tree = await createTestTree()
    const [user] = await tree.createLeaves('object', [{
        type: 'user', name: 'User', clients: { existing: { session: { token: 'old', expires: '2030-01-01T00:00:00.000Z' } } }
    }], envelope)
    await Promise.all(['client-a', 'client-b'].map(clientId => tree.execute({
        ...envelope, execute: 'object.update', object: { uuid: user.uuid,
            $update: { $set: { [`clients.${clientId}.session`]: { token: clientId, expires: '2030-01-01T00:00:00.000Z' } } } }
    })))
    const [updated] = (await tree.execute({ ...envelope, execute: 'object.read', object: { uuid: user.uuid } })).object
    assert.equal(updated.name, 'User')
    assert.equal(updated.clients.existing.session.token, 'old')
    assert.equal(updated.clients['client-a'].session.token, 'client-a')
    assert.equal(updated.clients['client-b'].session.token, 'client-b')
})

test('indexed reads do not wait for queued creates and omit them until the indexer catches up', async () => {
    const tree = await createTestTree({ size: 4, leafSize: 4 })
    await tree.createLeaf('object', { value: 'existing' }, envelope)
    await waitForIdle(tree)

    const insertMany = Branches.prototype.insertMany
    let startIndexing
    let releaseIndexing
    const started = new Promise(resolve => { startIndexing = resolve })
    const gate = new Promise(resolve => { releaseIndexing = resolve })
    Branches.prototype.insertMany = async function(entries) {
        if (this.key === 'value') {
            startIndexing()
            await gate
        }
        return await insertMany.call(this, entries)
    }
    try {
        const queued = await tree.createLeaf('object', { value: 'pending' }, envelope)
        await started
        const branch = await tree.getPrimaryBranch({ ...envelope, execute: 'object.read' })
        const plan = planQuery(branch, { value: 'pending' })
        assert.equal(plan.kind, 'query')
        const results = []
        for await (const leaf of tree.getLeaves(plan)) results.push(leaf)
        assert.equal(results.some(leaf => leaf.uuid === queued.uuid), false)

        releaseIndexing()
        await waitForIdle(tree)
        const indexed = []
        for await (const leaf of tree.getLeaves(planQuery(await tree.getPrimaryBranch({ ...envelope, execute: 'object.read' }), { value: 'pending' }))) indexed.push(leaf)
        assert.deepEqual(indexed.map(leaf => leaf.uuid), [queued.uuid])
    } finally {
        releaseIndexing()
        Branches.prototype.insertMany = insertMany
    }
})

test('queued changes coalesce by leaf and batch entries for the same index tree', async () => {
    const batches = []
    const insertMany = Branches.prototype.insertMany
    Branches.prototype.insertMany = async function(entries) {
        batches.push({ key: this.key, length: entries.length })
        return await insertMany.call(this, entries)
    }
    try {
        const tree = await createTestTree({ size: 16, leafSize: 16 })
        const leaves = await tree.createLeaves('object', Array.from({ length: 12 }, (_, value) => ({ value, group: 'shared' })), envelope)
        for (const leaf of leaves) {
            await leaf.setValue('group', 'merged')
            await leaf.setValue('group', 'merged')
        }
        await waitForIdle(tree)
        assert.ok(batches.some(batch => batch.key === 'group' && batch.length >= leaves.length))
        const oldEntries = []
        for await (const entry of tree.range('group', 'string', { min: 'shared', max: 'shared' })) oldEntries.push(entry)
        assert.equal(oldEntries.length, 0)
        const currentEntries = []
        for await (const entry of tree.range('group', 'string', { min: 'merged', max: 'merged' })) currentEntries.push(entry)
        assert.equal(currentEntries.length, leaves.length)
    } finally {
        Branches.prototype.insertMany = insertMany
    }
})

test('new Tree streams sorted ranges across split branches and updates leaf indexes', async () => {
    const tree = await createTestTree({ size: 4, leafSize: 4 })
    const expected = []
    for (let score = 0; score < 40; score++) {
        expected.push(await tree.createLeaf('object', { name: `item-${score}`, score }, envelope))
    }

    await waitForIdle(tree)
    const entries = []
    for await (const entry of tree.range('score', 'number', { min: 0, max: 39 })) entries.push(entry)
    const rootBranch = (await tree.getPrimaryBranch({ ...envelope, execute: 'object.read' })).fields.find(field => field.key === 'score')

    assert.equal(entries.length, 40)
    assert.equal(new Set(entries.map(entry => entry.uuid)).size, 40)
    assert.ok(entries.every((entry, index) => index === 0 || entries[index - 1].value <= entry.value))
    assert.equal(rootBranch.count, 40)
    assert.ok(rootBranch.branches.length > 1)
    const branch = await tree.branches.get(rootBranch.branches[0].uuid)
    const branchEntries = []
    for await (const entry of tree.range('score', 'number', { branchUuid: branch.uuid })) branchEntries.push(entry)
    assert.ok(branchEntries.length > 0 && branchEntries.length < entries.length)

    const matching = []
    const stoppedAfter = await tree.visitRange('score', 'number', { min: 0, max: 39 }, async leaf => {
        if (leaf.score % 2 === 0) matching.push(leaf.score)
        if (matching.length === 3) return Symbol.for('cocreate.db.tree.stop')
    })
    assert.deepEqual(matching, [0, 2, 4])
    assert.equal(stoppedAfter, 5)

    const fullScan = []
    await tree.visitLeaves(async leaf => {
        if (leaf._tree === 'object') fullScan.push(leaf.uuid)
    })
    assert.equal(fullScan.length, 40)

    const visited = await tree.visitRange('score', 'number', { min: 0, max: 39 }, async leaf => {
        if (leaf.score === 0) await tree.updateLeaf(leaf.uuid, { score: 41 })
    }, { mutating: true })
    assert.equal(visited, 40)
    await waitForIdle(tree)
    const updated = []
    for await (const leaf of tree.rangeLeaves('score', 'number', { min: 41, max: 41 })) updated.push(leaf.name)
    assert.deepEqual(updated, ['item-0'])
})

test('Tree harvests a complete primary table and hydrates it without disturbing its neighbor', async () => {
    const tree = await createTestTree({ persistence: new MemoryDisk(), size: 4, leafSize: 4 })
    const first = [], second = []
    for (let score = 0; score < 20; score++) {
        first.push(await tree.createLeaf('object', { score }, envelope))
        second.push(await tree.createLeaf('object', { score }, { ...envelope, array: 'neighbor' }))
    }
    await waitForIdle(tree)
    const uuid = first[0].parent
    const before = tree.config.indexes.filter(index => index.primary === uuid)
    assert.ok(before.length > 0)
    assert.deepEqual(await tree.harvest({ uuid }), { count: 1 })
    assert.equal(tree.harvestCandidates.some(group => group.uuid === uuid), false)
    assert.equal(await tree.leaves.get(second[0].uuid), second[0], 'neighbor remains resident')
    const response = await tree.execute({ ...envelope, execute: 'object.read', filter: { query: { score: { $gte: 0 } }, limit: 0 } })
    assert.equal(response.success, true)
    assert.equal(response.object.length, 20)
    assert.notEqual(response.object.find(leaf => leaf.uuid === first[0].uuid), first[0])
    await waitForIdle(tree)
    assert.deepEqual(tree.config.indexes.filter(index => index.primary === uuid), before, 'hydration preserves index UUIDs')
    const updated = await tree.execute({ ...envelope, execute: 'object.update', object: { uuid: first[0].uuid, score: 41 } })
    assert.equal(updated.success, true)
    await waitForIdle(tree)
    const read = await tree.execute({ ...envelope, execute: 'object.read', filter: { query: { score: 41 } } })
    assert.deepEqual(read.object.map(leaf => leaf.uuid), [first[0].uuid])
    await tree.close()
})

test('explicit harvesting has no storage blocker when adapters are absent', async () => {
    const tree = await createTestTree()
    const leaf = await tree.createLeaf('object', { score: 1 }, envelope)
    await waitForIdle(tree)
    assert.deepEqual(await tree.harvest({ uuid: leaf.parent }), { count: 1 })
    assert.equal(tree.trees.has(leaf.parent), false)
    await tree.close()
})

test('new Tree persists leaf deletion after the queued index work', async () => {
    const persistence = new MemoryDisk()
    const tree = inspectTree(new Tree())
    tree.persistence = persistence
    await tree.init({ uuid: 'primary', parent: 'primary', roots: { object: {} }, size: 4, leafSize: 4 })
    const leaf = await tree.createLeaf('object', { name: 'remove-me', score: 7 }, envelope)

    await waitForIdle(tree)
    assert.ok(persistence.hasLeaf(leaf.uuid))
    assert.ok(persistence.events.indexOf('branch-write') < persistence.events.indexOf('leaf-write'), 'priority branches are written before pending leaf files')

    await tree.removeLeaf(leaf.uuid)
    assert.equal(await tree.getLeaf(leaf.uuid), undefined)
    assert.ok(persistence.hasLeaf(leaf.uuid), 'persistence retains the file until the queued index work completes')

    await waitForIdle(tree)
    assert.equal(persistence.hasLeaf(leaf.uuid), false)
    assert.ok(persistence.events.includes('branch-write'))
    assert.ok(persistence.events.includes('leaf-delete'))
    assert.equal(Object.keys(persistence.queue).length, 0, 'the adapter completes all file operations')
})


test('nested tables own independent Trees and unfinished storage protects only its own primary', async () => {
    const persistence = new MemoryDisk()
    const tree = await createTestTree({ persistence, roots: {
        storage: {}, database: { parent: 'storage' }, array: { parent: 'database' },
        child: { parent: 'array' }, object: { parent: 'child' }
    } })
    const scope = { ...envelope, child: 'nested' }
    const nested = await tree.createLeaf('object', { score: 7 }, scope)
    const neighbor = await tree.createLeaf('object', { score: 9 }, { ...scope, array: 'neighbor' })
    await waitForIdle(tree)
    const primary = nested.parent
    let release, entered
    const gate = new Promise(resolve => { release = resolve })
    const started = new Promise(resolve => { entered = resolve })
    const accessPersistence = persistence.access.bind(persistence)
    persistence.access = async request => {
        if (request.kind === 'leaf' && request.operation !== 'read') { entered(); await gate }
        return accessPersistence(request)
    }
    try {
        await tree.updateLeaf(nested.uuid, { score: 8 })
        await started
        assert.deepEqual(await tree.harvest({ uuid: primary }), { count: 0 })
        release()
        await waitForIdle(tree)
        assert.deepEqual(await tree.harvest({ uuid: primary }), { count: 1 })
        assert.equal(await tree.leaves.get(neighbor.uuid), neighbor)
        const read = await tree.execute({ ...scope, execute: 'object.read', filter: { query: { score: 8 } } })
        assert.equal(read.success, true)
        assert.deepEqual(read.object.map(leaf => leaf.uuid), [nested.uuid])
    } finally { release(); await tree.close() }
})

test('a bounded range crosses duplicate-value branches and hydrates only visited branches', async () => {
    const persistence = new MemoryDisk()
    const tree = await createTestTree({ persistence, size: 4, leafSize: 4 })
    const values = Array.from({ length: 32 }, (_, i) => ({
        uuid: `range-${String(i).padStart(2, '0')}`, score: i < 4 ? 0 : i < 28 ? 1 : 2
    }))
    const request = { ...envelope, execute: 'object.read' }
    const collect = async options => {
        const ids = []
        for await (const entry of tree.range('score', 'number', options)) ids.push(entry.uuid)
        return ids
    }
    try {
        const created = await tree.execute({ ...envelope, execute: 'object.create', object: values })
        assert.equal(created.success, true, created.error?.join('; '))
        await waitForIdle(tree)
        const primary = created.object[0].parent
        const expected = values.slice(4, 28).map(value => value.uuid)
        assert.deepEqual(await collect({ min: 1, max: 1 }), expected)
        const field = (await tree.getPrimaryBranch(request)).fields.find(field => field.key === 'score')
        const child = field.branches.find(ref => ref.lastValue === 1 && ref.firstValue <= 1)
        assert.ok(child)
        const subtree = await collect({ min: 1, max: 1, branchUuid: child.uuid })
        assert.ok(subtree.length > 0 && subtree.length < expected.length)
        assert.ok(subtree.every(uuid => expected.includes(uuid)))

        assert.deepEqual(await tree.harvest({ uuid: primary }), { count: 1 })
        await tree.getPrimaryBranch(request)
        const start = persistence.events.length
        const cursor = tree.range('score', 'number', { min: 1, max: 1 })
        assert.equal((await cursor.next()).value.uuid, expected[0])
        await cursor.return()
        const earlyReads = persistence.events.slice(start).filter(event => event === 'branch-read').length
        assert.ok(earlyReads > 0)
        assert.deepEqual(await collect({ min: 1, max: 1 }), expected)
        const fullReads = persistence.events.slice(start).filter(event => event === 'branch-read').length
        assert.ok(fullReads > earlyReads)
        assert.equal(persistence.events.slice(start).includes('leaf-read'), false)
        assert.deepEqual(await collect({ min: 9, max: 10 }), [])
    } finally { await tree.close() }
})

test('cold leaf readers share a persistence read and receive the same live object', async () => {
    const { promise, resolve } = Promise.withResolvers()
    let reads = 0
    const leaves = new Leaves({ persistence: () => { reads++; return promise } })
    leaves.belongs = object => object.parent === 'primary'

    const requests = Array.from({ length: 16 }, () => leaves.get('shared'))
    resolve(JSON.stringify({ object: { uuid: 'shared', root: 'object', parent: 'primary', value: 42 } }))
    const [first, ...rest] = await Promise.all(requests)
    assert.equal(first.value, 42)
    for (const object of rest) assert.equal(object, first)
    assert.equal(await leaves.get('shared'), first)
    assert.equal(reads, 1)
})

test('cold leaf reads can retry after failure and cannot restore a deleted leaf', async () => {
    const { promise, resolve } = Promise.withResolvers()
    let reads = 0
    const leaves = new Leaves({ persistence: async () => {
        if (++reads === 1) throw new Error('temporary outage')
        return promise
    } })
    leaves.belongs = () => true
    leaves.deleted = new Map()

    const failed = await Promise.allSettled([leaves.get('shared'), leaves.get('shared')])
    for (const result of failed) {
        assert.equal(result.status, 'rejected')
        assert.match(result.reason.message, /temporary outage/)
    }
    assert.equal(reads, 1)

    const pending = leaves.get('shared')
    await Promise.resolve()
    assert.equal(reads, 2)
    leaves.deleted.set('shared', true)
    assert.equal(await leaves.get('shared'), undefined)
    resolve(JSON.stringify({ object: { uuid: 'shared', root: 'object' } }))
    assert.equal(await pending, undefined)
    assert.equal(leaves.size, 0)
})

test('leaf indexing preserves paths and empty values while rejecting prohibited path segments', () => {
    assert.deepEqual(indexValues({ constructorName: 'safe', a: [null, [], { b: {} }] }), new Map([
        ['constructorName', 'safe'],
        ['a[0]', null],
        ['a[1]', []],
        ['a[2].b', {}]
    ]))
    assert.throws(() => indexValues({ a: [{ constructor: { value: true } }] }), /unsupported key/)
    assert.throws(() => indexValues({ 'a.prototype.b': 1 }), /unsupported key/)
    assert.throws(() => indexValues(JSON.parse('{"__proto__":1}')), /unsupported key/)
})

test('leaf snapshots are serialized only when a persistence adapter is attached', async () => {
    const tree = inspectTree(new Tree())
    await tree.init({ uuid: 'primary', parent: 'primary', roots: { object: {} } })
    const leaf = await tree.createLeaf('object', { score: 1 }, envelope)
    const stringify = JSON.stringify
    let snapshots = 0
    JSON.stringify = (value, ...args) => {
        if (value?.object === leaf) snapshots++
        return stringify(value, ...args)
    }
    try {
        await waitForIdle(tree)
        assert.equal(snapshots, 0)
        assert.equal(tree.config.indexes.find(index => index.key === 'score').count, 1)

        const persistence = new MemoryDisk()
        tree.persistence = persistence
        await tree.updateLeaf(leaf.uuid, { score: 2 })
        await waitForIdle(tree)
        assert.equal(snapshots, 1)
        assert.equal(JSON.parse(persistence.readLeaf(leaf.uuid)).object.score, 2)
    } finally {
        JSON.stringify = stringify
        await tree.close()
    }
})
