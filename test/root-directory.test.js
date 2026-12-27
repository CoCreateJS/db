import test from 'node:test'
import assert from 'node:assert/strict'
import { Branches, BranchStorage, compare, isStructuralId } from '../src/server/trees/tree/branches.js'
import Root from '../src/server/trees/tree/root.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { init as initPersistence } from '../src/server/persistence/index.js'

function fixture() {
    const index = new Branches(8, null, 'value', 4, undefined, { independent: true })
    const root = new Root(3).bindSource(index)
    return { index, root }
}
const entry = (value, id = value) => ({ value, uuid: String(id).padStart(8, '0') })
const persistenceIdentity = { organizationId: 'root-test-org', seed: 'root-test-seed',
    seeds: { storage: 'root-test-storage', database: 'root-test-database', array: 'root-test-array' } }
function persistedBranches(persistence) {
    return new BranchStorage(request => persistence.execute({ ...persistenceIdentity, ...request,
        ...(request.operation === 'read' ? { structured: true } : {}) }),
        () => undefined, {
            serializeEntry: entry => ({ uuid: entry.uuid }),
            restoreEntry: (reference, index, value) => ({ uuid: reference.uuid ?? reference, value, index, tree: index.tree })
        })
}
async function persistBranches(persistence, local, indexes) {
    const changes = indexes.flatMap(index => local.takeChanges(index)).concat(local.takeChanges())
    for (const request of changes)
        await persistence.execute({ ...persistenceIdentity, ...request })
    await persistence.idle()
}
async function collect(index, min, max) {
    const result = []
    for await (const item of index.scan(min, max)) result.push(item.value)
    return result
}

test('mixed typed Branch values order, split, persist and restore distinctly', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-root-mixed-types-'))
    let persistence
    t.after(async () => {
        try { await persistence?.idle() }
        finally { await rm(directory, { recursive: true, force: true }) }
    })
    persistence = await initPersistence({ directory, onError: error => { throw error } })
    const local = persistedBranches(persistence)
    const index = new Branches(4, local, 'value', 4, undefined, { independent: true })
    const root = new Root(2, local, undefined, 'value').bindSource(index)
    const values = [2, '2', 0, false, null, '10', true, [], {}]
    const entries = values.map((value, i) => entry(value, `mixed-${i}`))
    const expected = [null, false, true, 0, 2, '10', '2', [], {}]
    const rootUuid = root.topBranch.uuid

    assert.ok(compare(null, 0) < 0)
    assert.ok(compare(false, 0) < 0)
    assert.ok(compare(2, '2') < 0)
    assert.ok(compare('10', '2') < 0)
    for (let i = 0; i < expected.length; i++)
        for (let j = i + 1; j < expected.length; j++)
            assert.ok(compare(expected[i], expected[j]) < 0, `expected ${String(expected[i])} before ${String(expected[j])}`)

    for (const item of entries) await index.insert(item)
    assert.ok(root.topBranch.branches, 'mixed values trigger ordinary Root splitting')
    assert.deepEqual(await collect(index), expected)
    assert.deepEqual(await collect(index, 2, 2), [2])
    assert.deepEqual(await collect(index, '2', '2'), ['2'])
    for (const item of entries) assert.equal(await index.lookup(item.value, item.uuid), item)
    assert.equal(root.topBranch.uuid, rootUuid)

    await persistBranches(persistence, local, [index, root])
    const coldLocal = persistedBranches(persistence)
    const coldIndex = new Branches(4, coldLocal, 'value', 4, undefined, { independent: true })
    const coldRoot = new Root(2, coldLocal, rootUuid, 'value')
    await coldRoot.restoreSource(coldIndex, { uuid: rootUuid, ...root.metadata() })
    assert.deepEqual(await collect(coldIndex), expected)
    assert.deepEqual(await collect(coldIndex, 2, 2), [2])
    assert.deepEqual(await collect(coldIndex, '2', '2'), ['2'])
    for (const item of entries) {
        const restored = await coldIndex.lookup(item.value, item.uuid)
        assert.ok(restored)
        assert.equal(typeof restored.value, typeof item.value)
        assert.deepEqual(restored.value, item.value)
    }
    assert.equal(coldRoot.topBranch.uuid, rootUuid)
})

test('Root and Branch persistence requests retain their exact field key', async () => {
    const requests = []
    const local = new BranchStorage(async request => {
        requests.push(request)
        return request.operation === 'read' ? { entries: [], length: 0 } : { accepted: true }
    }, () => undefined)
    const key = 'profile.addresses[0].postalCode'
    const branch = new Branches(4, local, key, 4, 'branch-id')
    branch.kind = 'branch'
    const root = new Root(4, local, 'root-id', key)

    assert.equal(root.key, key)
    await root.initialize()
    await branch.initialize()
    assert.deepEqual(requests.splice(0).map(({ operation, kind, key: field }) => [operation, kind, field]), [
        ['read', 'root', key], ['read', 'branch', key]
    ])

    for (const tree of [root, branch]) tree.topBranch.refresh()
    const writes = local.takeChanges()
    assert.deepEqual(writes.map(({ operation, kind, key: field }) => [operation, kind, field]).sort(), [
        ['write', 'branch', key], ['write', 'root', key]
    ])

    for (const tree of [root, branch]) local.discard(tree.topBranch)
    const deletes = local.takeChanges()
    assert.deepEqual(deletes.map(({ operation, kind, key: field }) => [operation, kind, field]).sort(), [
        ['delete', 'branch', key], ['delete', 'root', key]
    ])
})

test('structural identities are scoped by owner tree, kind, field and Sprout', async () => {
    const local = new BranchStorage(async () => undefined, () => undefined)
    const branch = new Branches(4, local, 'profile.address', 4, 0)
    branch.kind = 'branch'
    const root = new Root(4, local, 0, 'profile.address')
    const otherField = new Branches(4, local, 'settings', 4, 0)
    otherField.kind = 'branch'
    const otherSproutLocal = new BranchStorage(async () => undefined, () => undefined)
    const otherSprout = new Branches(4, otherSproutLocal, 'profile.address', 4, 0)

    assert.equal(isStructuralId(0), true)
    assert.equal(isStructuralId(-1), false)
    assert.equal(local.get(branch, 0), branch.topBranch)
    assert.equal(local.get(root, 0), root.topBranch)
    assert.equal(local.get(otherField, 0), otherField.topBranch)
    assert.equal(otherSproutLocal.get(otherSprout, 0), otherSprout.topBranch)
    assert.equal(local.residentCount, 3)
    assert.equal(otherSproutLocal.residentCount, 1)

    for (const tree of [branch, root, otherField]) tree.topBranch.refresh()
    const writes = local.takeChanges()
    assert.equal(writes.length, 3)
    assert.deepEqual(writes.map(({ uuid, kind, key }) => [uuid, kind, key]).sort((a, b) =>
        `${a[1]}:${a[2]}`.localeCompare(`${b[1]}:${b[2]}`)), [
        [0, 'branch', 'profile.address'],
        [0, 'branch', 'settings'],
        [0, 'root', 'profile.address']
    ])

    for (const tree of [branch, root, otherField]) local.discard(tree.topBranch)
    assert.equal(local.isDiscarded(branch, 0), true)
    assert.equal(local.isDiscarded(root, 0), true)
    assert.equal(local.isDiscarded(otherField, 0), true)
    assert.equal(local.isDiscarded(otherSprout, 0), false)
    assert.deepEqual(local.takeChanges().map(({ uuid, operation, kind, key }) =>
        [uuid, operation, kind, key]).sort((a, b) => `${a[2]}:${a[3]}`.localeCompare(`${b[2]}:${b[3]}`)), [
        [0, 'delete', 'branch', 'profile.address'],
        [0, 'delete', 'branch', 'settings'],
        [0, 'delete', 'root', 'profile.address']
    ])
})

test('structural identity zero resolves from persisted parent references', async () => {
    const records = new Map([
        [0, { parent: null, branches: [], length: 0 }],
        [7, { parent: 0, previous: 0, next: 0, entries: [], length: 0 }]
    ])
    const local = new BranchStorage(async ({ operation, uuid }) => operation === 'read' ? records.get(uuid) : undefined,
        () => undefined)
    const tree = new Branches(4, local, 'profile.address', 4, 0)

    const child = await tree.loadUuid(7)
    assert.equal(child.parent, tree.topBranch)
    assert.equal(child.parentUuid, 0)
    assert.equal((await child.getPrevious()).uuid, 0)
    assert.equal((await child.getNext()).uuid, 0)
    assert.equal(local.get(tree, 0), tree.topBranch)
    assert.equal(local.get(tree, 7), child)
})

test('independent empty index, first insertion and recursive overflow', async () => {
    const { index, root } = fixture()
    const rootUuid = root.topBranch.uuid
    assert.equal(index.topBranch, undefined)
    assert.deepEqual(await collect(index), [])
    for (let i = 1; i <= 80; i++) await index.insert(entry(i))
    assert.deepEqual(await collect(index, 25, 35), Array.from({length: 11}, (_, i) => i + 25))
    assert.deepEqual(root.metadata(), { count: 80, min: 1, max: 80 })
    assert.equal(root.topBranch.uuid, rootUuid)
    assert.ok(root.topBranch.branches)
    for (const branch of root.terminals.values()) assert.equal(branch.parent, null)
})

test('duplicate values, lookup, movement and empty index recreation', async () => {
    const { index, root } = fixture()
    const rootUuid = root.topBranch.uuid
    const entries = Array.from({length: 20}, (_, i) => entry(5, i))
    for (const item of entries) await index.insert(item)
    assert.equal((await collect(index, 5, 5)).length, 20)
    for (const item of entries) assert.equal(await index.lookup(item.value, item.uuid), item)
    assert.equal(await index.lookup(5, 'missing'), undefined)
    assert.equal(await index.lookup(6, 'missing'), undefined)
    await index.move(entries[0], 9, () => { entries[0].value = 9 })
    assert.equal(await index.lookup(9, entries[0].uuid), entries[0])
    for (const item of entries.slice(0, -1)) await index.remove(item)
    const retainedBranchUuid = 0
    await index.remove(entries.at(-1))
    assert.deepEqual(root.metadata(), { count: 0, min: undefined, max: undefined })
    assert.equal(root.topBranch.uuid, rootUuid)
    assert.ok(root.terminals.has(retainedBranchUuid))
    assert.equal(root.terminals.get(retainedBranchUuid).length, 0)
    assert.deepEqual(await collect(index), [])
    const retainedBranchUuids = new Set(root.terminals.keys())
    const replacement = entry(42)
    await index.insert(replacement)
    assert.equal(root.topBranch.uuid, rootUuid)
    assert.ok(retainedBranchUuids.has(replacement.index.uuid))
    assert.equal(replacement.index.uuid, retainedBranchUuid)
    assert.deepEqual(await collect(index), [42])
})

test('persisted Root and its empty terminal Branch retain their identities', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-stable-root-'))
    let persistence, reopened
    t.after(async () => {
        try {
            await persistence?.idle()
            await reopened?.idle()
        } finally { await rm(directory, { recursive: true, force: true }) }
    })
    persistence = await initPersistence({ directory, onError: error => { throw error } })
    const local = persistedBranches(persistence)
    const index = new Branches(8, local, 'value', 4, undefined, { independent: true })
    const root = new Root(3, local, undefined, 'value').bindSource(index)
    const rootUuid = root.topBranch.uuid
    const items = Array.from({ length: 20 }, (_, i) => entry(i + 1, `item-${i}`))
    for (const item of items) await index.insert(item)
    const branchUuids = new Set(items.map(item => item.index.uuid))
    assert.ok(branchUuids.size > 1)
    assert.equal(root.topBranch.uuid, rootUuid)
    await persistBranches(persistence, local, [index, root])

    for (const item of items.slice(0, -1)) await index.remove(item)
    const retainedBranchUuid = 0
    await index.remove(items.at(-1))
    assert.equal(root.topBranch.uuid, rootUuid)
    assert.equal(root.terminals.size, 1)
    assert.equal(root.terminals.get(retainedBranchUuid).length, 0)
    assert.equal((await root.references()).length, 1)
    for (const branchUuid of branchUuids)
        if (branchUuid !== retainedBranchUuid) assert.ok(local.isDiscarded(index, branchUuid))
    await persistBranches(persistence, local, [index, root])
    await persistence.idle()

    reopened = await initPersistence({ directory, onError: error => { throw error } })
    const coldLocal = persistedBranches(reopened)
    const coldIndex = new Branches(8, coldLocal, 'value', 4, undefined, { independent: true })
    const coldRoot = new Root(3, coldLocal, rootUuid, 'value')
    await coldRoot.restoreSource(coldIndex, { uuid: rootUuid, count: 0 })
    assert.deepEqual(await collect(coldIndex), [])
    const emptyReferences = await coldRoot.references()
    assert.equal(emptyReferences.length, 1)
    assert.equal(emptyReferences[0].uuid, retainedBranchUuid)
    assert.equal(emptyReferences[0].length, 0)
    for (const branchUuid of branchUuids)
        if (branchUuid !== retainedBranchUuid) assert.equal(await coldLocal.readByUuid(coldIndex, branchUuid), undefined)

    const replacement = entry(42, 'replacement')
    await coldIndex.insert(replacement)
    assert.equal(coldRoot.topBranch.uuid, rootUuid)
    assert.equal(replacement.index.uuid, retainedBranchUuid)
    assert.deepEqual(await collect(coldIndex), [42])
    for (let i = 0; i < 3; i++) {
        await coldIndex.remove(replacement)
        assert.equal((await coldRoot.references()).length, 1)
        replacement.value++
        await coldIndex.insert(replacement)
        assert.equal(replacement.index.uuid, retainedBranchUuid)
        assert.equal(coldRoot.topBranch.uuid, rootUuid)
    }
})

test('attached directory detaches existing terminals and routes boundary lookups', async () => {
    const index = new Branches(8, null, 'value', 4)
    for (let value = 0; value < 80; value++) await index.insert(entry(value))
    const root = await new Root(3).attach(index)
    assert.ok(root.terminals.size >= 20)
    assert.equal(root.topBranch.length, root.terminals.size)
    for (const terminal of root.terminals.values()) assert.equal(terminal.parent, null)
    assert.deepEqual(await collect(index, 38, 42), [38, 39, 40, 41, 42])
    assert.equal((await index.lookup(40, entry(40).uuid))?.value, 40)
    assert.equal(await index.lookup(40, 'absent'), undefined)
    assert.equal(await index.lookup(-1, entry(-1).uuid), undefined)

    for (const value of [-1, 40.5, 80]) await index.insert(entry(value, `edge-${value}`))
    assert.deepEqual(await collect(index, -1, 80), [
        -1, ...Array.from({length: 80}, (_, i) => i), 40.5, 80
    ].sort((a, b) => a - b))
    assert.equal(root.metadata().count, 83)
    assert.equal(root.metadata().min, -1)
    assert.equal(root.metadata().max, 80)
})

test('duplicate UUID order and direct terminal references survive root pages', async () => {
    const { index, root } = fixture()
    const entries = Array.from({length: 80}, (_, i) => entry(5, i))
    await Promise.all(entries.map(item => index.insert(item)))
    const result = []
    for await (const item of index.scan(5, 5)) result.push(item.uuid)
    assert.deepEqual(result, entries.map(item => item.uuid))
    assert.ok(root.topBranch.branches)
    assert.equal(root.topBranch.length, root.terminals.size)
    for (const [uuid, terminal] of root.terminals) {
        const reference = terminal.directoryEntry
        assert.equal(reference.uuid, uuid)
        assert.equal(root.terminals.get(uuid).uuid, uuid)
        assert.equal(await index.findUuid(uuid), root.terminals.get(uuid))
    }
})

test('descending insertions retain ordered exact and inclusive range scans', async () => {
    const { index, root } = fixture()
    for (let value = 99; value >= 0; value--) await index.insert(entry(value))
    assert.deepEqual(await collect(index, 40, 44), [40, 41, 42, 43, 44])
    assert.deepEqual(await collect(index, 50, 50), [50])
    assert.equal(root.metadata().count, 100)
    assert.equal(root.metadata().min, 0)
    assert.equal(root.metadata().max, 99)
})

test('range scan visits only relevant terminal branches', async () => {
    const { index, root } = fixture()
    for (let value = 0; value < 400; value++) await index.insert(entry(value))
    const original = index.scan
    const visited = new Set()
    index.scan = async function* (min, max, node) {
        if (node && !node.branches) visited.add(node.uuid)
        yield* original.call(this, min, max, node)
    }
    const result = await collect(index, 190, 193)
    assert.deepEqual(result, [190, 191, 192, 193])
    assert.ok(visited.size > 0)
    assert.ok(visited.size < root.terminals.size, `${visited.size} of ${root.terminals.size} terminals visited`)
})

test('randomized inserts and concurrent updates preserve directory metadata', async () => {
    const { index, root } = fixture()
    const values = Array.from({length: 120}, (_, i) => (i * 37) % 120)
    for (const value of values) await index.insert(entry(value))
    const items = values.map((value, i) => entry(value, `u${String(i).padStart(5, '0')}`))
    await Promise.all(items.map(item => index.insert(item)))
    assert.deepEqual(await collect(index), [...values, ...values].sort((a, b) => a - b))
    await Promise.all(items.slice(0, 30).map(item => index.move(item, item.value + 200, () => { item.value += 200 })))
    const all = []
    for await (const item of index.scan()) all.push(item)
    assert.equal(all.length, 240)
    const refs = []
    for await (const reference of root.scan()) refs.push(reference)
    assert.equal(new Set(refs.map(ref => ref.uuid)).size, refs.length)
    assert.equal(root.metadata().count, 240)
    assert.equal(root.metadata().min, 0)
    assert.equal(root.metadata().max, 313)
    for (let i = 1; i < refs.length; i++) {
        assert.ok(refs[i - 1].firstValue < refs[i].firstValue ||
            refs[i - 1].firstValue === refs[i].firstValue && refs[i - 1].firstUuid < refs[i].firstUuid)
    }
})

test('observed byte capacity splits terminal pages independently of length', async () => {
    const index = new Branches(Infinity)
    index.capacity.bytes = 100
    await index.insert(entry(1))
    index.topBranch.bytes = 100
    await index.insert(entry(2))
    assert.ok(index.topBranch.branches)
    assert.deepEqual(await collect(index), [1, 2])
    assert.equal(index.topBranch.branches[0].bytes, undefined)
})

test('root byte capacity uses the shared split policy', async () => {
    const root = new Root({ length: 0, bytes: 100 })
    await root.insert(entry(1))
    root.topBranch.bytes = 100
    await root.insert(entry(2))
    assert.ok(root.topBranch.branches)
    assert.deepEqual(await collect(root), [1, 2])
})

test('persisted byte metadata triggers natural Branch and Root splits and keeps oversized singletons intact', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-root-bytes-'))
    let persistence
    t.after(async () => {
        try { await persistence?.idle() }
        finally { await rm(directory, { recursive: true, force: true }) }
    })
    persistence = await initPersistence({ directory, onError: error => { throw error } })
    const local = persistedBranches(persistence)
    const index = new Branches(100, local, 'value', 100, undefined, { independent: true })
    index.capacity.bytes = 1
    const root = new Root({ length: 100, bytes: 1 }, local, undefined, 'value').bindSource(index)

    await index.insert(entry(5, 'a'))
    await persistBranches(persistence, local, [index, root])
    const terminal = [...local.values(index)].find(branch => !branch.branches)
    assert.ok(terminal?.bytes > 1, 'the persistence serializer recorded actual Branch bytes')
    assert.ok(root.topBranch.bytes > 1, 'the persistence serializer recorded actual Root bytes')
    assert.equal(terminal.branches, undefined, 'one oversized entry remains a singleton')
    assert.equal(root.topBranch.branches, undefined, 'one oversized directory reference remains a singleton')

    await index.insert(entry(5, 'b'))
    assert.equal((await root.references()).length, 2, 'the observed Branch byte size triggers splitting on the next insertion')
    assert.ok(root.topBranch.branches, 'the observed Root byte size triggers splitting on the next reconciliation')
    assert.deepEqual(await collect(index, 5, 5), [5, 5])
    assert.ok((await root.references()).every(reference => reference.length >= 1), 'splitting preserves minimum page cardinality')
    await persistBranches(persistence, local, [index, root])
})

test('combined length and byte limits split on the first reached threshold', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-root-combined-capacity-'))
    let persistence
    t.after(async () => {
        try { await persistence?.idle() }
        finally { await rm(directory, { recursive: true, force: true }) }
    })
    persistence = await initPersistence({ directory, onError: error => { throw error } })

    const byteLocal = persistedBranches(persistence)
    const byteFirst = new Branches(100, byteLocal, 'byte-first', 100, undefined, { independent: true })
    byteFirst.capacity.bytes = 1
    const byteRoot = new Root({ length: 100, bytes: 0 }, byteLocal, undefined, 'byte-first').bindSource(byteFirst)
    await byteFirst.insert(entry(1, 'a'))
    await persistBranches(persistence, byteLocal, [byteFirst, byteRoot])
    await byteFirst.insert(entry(2, 'b'))
    assert.equal((await byteRoot.references()).length, 2, 'byte capacity is reached before the length capacity')

    const lengthLocal = persistedBranches(persistence)
    const lengthFirst = new Branches(100, lengthLocal, 'length-first', 2, undefined, { independent: true })
    lengthFirst.capacity.bytes = 1_000_000
    const lengthRoot = new Root({ length: 100, bytes: 0 }, lengthLocal, undefined, 'length-first').bindSource(lengthFirst)
    await lengthFirst.insert(entry(1, 'a'))
    await persistBranches(persistence, lengthLocal, [lengthFirst, lengthRoot])
    await lengthFirst.insert(entry(2, 'b'))
    assert.equal((await lengthRoot.references()).length, 1, 'the byte capacity alone has not split the Branch')
    await lengthFirst.insert(entry(3, 'c'))
    assert.equal((await lengthRoot.references()).length, 2, 'length capacity is reached first when byte capacity is high')
})

test('cold Root pages preserve duplicate boundary ordering and exact UUID lookup', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-root-cold-duplicates-'))
    let persistence
    t.after(async () => {
        try { await persistence?.idle() }
        finally { await rm(directory, { recursive: true, force: true }) }
    })
    persistence = await initPersistence({ directory, onError: error => { throw error } })
    const local = persistedBranches(persistence)
    const index = new Branches(3, local, 'value', 3)
    const root = new Root(3, local, undefined, 'value').bindSource(index)
    const entries = Array.from({ length: 60 }, (_, i) => entry(5, `id-${String(i).padStart(3, '0')}`))
    for (const item of entries) {
        await index.insert(item)
        await persistBranches(persistence, local, [index, root])
    }

    const coldLocal = persistedBranches(persistence)
    const coldIndex = new Branches(3, coldLocal, 'value', 3, index.topBranch.uuid)
    await coldIndex.initialize()
    const coldRoot = new Root(3, coldLocal, root.topBranch.uuid, 'value')
    await coldRoot.restoreSource(coldIndex, { uuid: root.topBranch.uuid, count: root.entryCount, max: root.maximum })
    const found = []
    for await (const item of coldIndex.scan(5, 5)) found.push(item.uuid)
    assert.deepEqual(found, entries.map(item => item.uuid))
    assert.equal((await coldIndex.lookup(5, entries[30].uuid))?.uuid, entries[30].uuid)
    assert.equal(await coldIndex.lookup(5, 'missing'), undefined)
})


test('decreasing global first boundary retains reference identity across recursive Root pages', async () => {
    const { index, root } = fixture()
    for (let value = 100; value < 180; value++) await index.insert(entry(value))
    assert.ok(root.topBranch.branches)
    const terminal = await root.locateTerminal(entry(99))
    const reference = terminal.directoryEntry
    const page = reference.index
    const item = entry(99)
    await index.insert(item)
    assert.equal(item.index, terminal)
    assert.equal(terminal.directoryEntry, reference)
    assert.equal(reference.index, page)
    assert.equal(reference.value, 99)
    assert.equal(reference.firstValue, 99)
    assert.equal(reference.sortUuid, item.uuid)
    assert.deepEqual(root.metadata(), { count: 81, min: 99, max: 179 })
    assert.deepEqual(await collect(index, 99, 102), [99, 100, 101, 102])
    for (let node = page; node; node = node.parent) {
        assert.equal(node.firstValue, 99)
        assert.equal(node.firstUuid, item.uuid)
    }
})

test('decreasing first UUID retains reference within a shared value group', async () => {
    const index = new Branches(8, null, 'value', 4, undefined, { independent: true })
    const root = new Root(100).bindSource(index)
    for (let id = 10; id < 30; id++) await index.insert(entry(5, id))
    const terminal = await root.locateTerminal(entry(5, 9))
    const reference = terminal.directoryEntry
    assert.ok(reference.index.entries[0][1].length > 1)
    await index.insert(entry(5, 9))
    assert.equal(terminal.directoryEntry, reference)
    assert.equal(reference.sortUuid, entry(5, 9).uuid)
    const ids = []
    for await (const item of index.scan(5, 5)) ids.push(item.uuid)
    assert.deepEqual(ids, Array.from({ length: 21 }, (_, i) => entry(5, i + 9).uuid))
    assert.deepEqual(root.metadata(), { count: 21, min: 5, max: 5 })
    // A different value requires separating the shared group.
    await index.insert(entry(4, 8))
    assert.deepEqual(await collect(index, 4, 5), [4, ...Array(21).fill(5)])
    assert.deepEqual(root.metadata(), { count: 22, min: 4, max: 5 })
})


test('rightward first boundaries retain reference identity across recursive Root pages', async () => {
    const { index, root } = fixture()
    const items = Array.from({ length: 80 }, (_, i) => entry(i))
    for (const item of items) await index.insert(item)
    assert.ok(root.topBranch.branches)
    const terminals = [...root.terminals.values()]
    const removed = new Set()
    for (const terminal of terminals) {
        if (terminal.length < 2) continue
        const reference = terminal.directoryEntry
        const page = reference.index
        const item = items[terminal.firstValue]
        await index.remove(item)
        removed.add(item.value)
        assert.equal(terminal.directoryEntry, reference)
        assert.equal(reference.index, page)
        assert.equal(reference.firstValue, terminal.firstValue)
        assert.equal(reference.value, terminal.firstValue)
        assert.equal(reference.length, terminal.length)
        assert.equal(await index.lookup(item.value, item.uuid), undefined)
    }
    const remaining = items.map(item => item.value).filter(value => !removed.has(value))
    assert.deepEqual(await collect(index), remaining)
    assert.deepEqual(root.metadata(), { count: remaining.length, min: remaining[0], max: remaining.at(-1) })
    assert.equal(root.maximum, remaining.at(-1))
    assert.equal((await root.references()).length, terminals.length)
})

test('rightward duplicate boundaries retain identity and regroup references', async () => {
    const index = new Branches(8, null, 'value', 4, undefined, { independent: true })
    const root = new Root(100).bindSource(index)
    const items = Array.from({ length: 20 }, (_, i) => entry(5, i))
    for (const item of items) await index.insert(item)
    const terminal = items[2].index
    const reference = terminal.directoryEntry
    const firstItem = items.find(item => item.uuid === terminal.firstUuid)
    const nextItem = terminal.entries[0][1][1]
    assert.ok(firstItem && nextItem)
    await index.remove(firstItem)
    assert.equal(terminal.directoryEntry, reference)
    assert.equal(reference.sortUuid, nextItem.uuid)
    const ids = []
    for await (const item of index.scan(5, 5)) ids.push(item.uuid)
    assert.deepEqual(ids, items.filter(item => item !== firstItem).map(item => item.uuid))

    const mixed = fixture()
    const values = [1, 1, 2, 3, 4, 5, 6, 7]
    const entries = values.map((value, i) => entry(value, i))
    for (const item of entries) await mixed.index.insert(item)
    const first = entries[0].index
    const ref = first.directoryEntry
    await mixed.index.remove(entries[0])
    assert.equal(first.directoryEntry, ref)
    assert.deepEqual(await collect(mixed.index), values.slice(1))
})

test('Root maximum remains correct through duplicate maxima and empty recreation', async () => {
    const { index, root } = fixture()
    const items = Array.from({ length: 40 }, (_, i) => entry(Math.floor(i / 4), i))
    for (const item of items) await index.insert(item)
    for (let i = items.length - 1; i >= 0; i--) {
        await index.remove(items[i])
        assert.equal(root.maximum, i ? items[i - 1].value : undefined)
        assert.equal(root.metadata().count, i)
    }
    await index.insert(entry(42))
    assert.equal(root.maximum, 42)
})

test('persisted interior Root child boundary updates even when parent bounds stay unchanged', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-root-interior-boundary-'))
    let persistence, reopened
    t.after(async () => {
        try {
            await persistence?.idle()
            await reopened?.idle()
        } finally { await rm(directory, { recursive: true, force: true }) }
    })
    persistence = await initPersistence({ directory, onError: error => { throw error } })
    const local = persistedBranches(persistence)
    const index = new Branches(8, local, 'value', 4, undefined, { independent: true })
    const root = new Root(3, local, undefined, 'value').bindSource(index)
    const items = Array.from({ length: 400 }, (_, i) => entry(i))
    for (const item of items) await index.insert(item)
    await persistBranches(persistence, local, [index, root])

    const item = items.find(item => {
        const terminal = item.index
        const page = terminal.directoryEntry?.index
        const siblings = page?.parent?.branches
        return terminal.length > 1 && terminal.firstUuid === item.uuid &&
            page.entries[0][1][0] === terminal.directoryEntry &&
            siblings?.indexOf(page) > 0
    })
    assert.ok(item, 'fixture must contain a non-leading Root child with a mutable first boundary')
    const page = item.index.directoryEntry.index
    const parent = page.parent
    const before = [parent.firstValue, parent.firstUuid, parent.lastValue, parent.lastUuid]
    const oldFirst = page.firstValue
    await index.remove(item)
    assert.ok(page.firstValue > oldFirst)
    assert.deepEqual([parent.firstValue, parent.firstUuid, parent.lastValue, parent.lastUuid], before)
    assert.ok(local.dirty.has(parent), 'parent must persist its changed child reference')
    await persistBranches(persistence, local, [index, root])

    reopened = await initPersistence({ directory, onError: error => { throw error } })
    const coldLocal = persistedBranches(reopened)
    const coldIndex = new Branches(8, coldLocal, 'value', 4, undefined, { independent: true })
    const coldRoot = new Root(3, coldLocal, root.topBranch.uuid, 'value')
    await coldRoot.restoreSource(coldIndex, { count: root.entryCount, max: root.maximum })
    const coldParent = await coldRoot.loadUuid(parent.uuid)
    const child = coldParent.branches.find(child => child.uuid === page.uuid)
    assert.ok(child)
    assert.equal(child.firstValue, page.firstValue)
    assert.equal(child.firstUuid, page.firstUuid)
    assert.deepEqual(await collect(coldIndex), items.filter(other => other !== item).map(other => other.value))
    assert.equal(await coldIndex.lookup(item.value, item.uuid), undefined)
})
