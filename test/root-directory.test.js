import test from 'node:test'
import assert from 'node:assert/strict'
import { Branches } from '../src/server/trees/tree/branches.js'
import Root from '../src/server/trees/tree/root.js'

function fixture() {
    const index = new Branches(8, null, 'value', 4, undefined, { independent: true })
    const root = new Root(3).bindSource(index)
    return { index, root }
}
const entry = (value, id = value) => ({ value, uuid: String(id).padStart(8, '0') })
async function collect(index, min, max) {
    const result = []
    for await (const item of index.scan(min, max)) result.push(item.value)
    return result
}

test('independent empty index, first insertion and recursive overflow', async () => {
    const { index, root } = fixture()
    assert.equal(index.topBranch, undefined)
    assert.deepEqual(await collect(index), [])
    for (let i = 1; i <= 80; i++) await index.insert(entry(i))
    assert.deepEqual(await collect(index, 25, 35), Array.from({length: 11}, (_, i) => i + 25))
    assert.deepEqual(root.metadata(), { count: 80, min: 1, max: 80 })
    assert.ok(root.topBranch.branches)
    for (const branch of root.terminals.values()) assert.equal(branch.parent, null)
})

test('duplicate values, lookup, movement and empty index recreation', async () => {
    const { index, root } = fixture()
    const entries = Array.from({length: 20}, (_, i) => entry(5, i))
    for (const item of entries) await index.insert(item)
    assert.equal((await collect(index, 5, 5)).length, 20)
    for (const item of entries) assert.equal(await index.lookup(item.value, item.uuid), item)
    assert.equal(await index.lookup(5, 'missing'), undefined)
    assert.equal(await index.lookup(6, 'missing'), undefined)
    await index.move(entries[0], 9, () => { entries[0].value = 9 })
    assert.equal(await index.lookup(9, entries[0].uuid), entries[0])
    await Promise.all(entries.map(item => index.remove(item)))
    assert.deepEqual(root.metadata(), { count: 0, min: undefined, max: undefined })
    assert.equal(root.topBranch.branches, undefined)
    assert.equal(root.topBranch.length, 0)
    assert.equal(root.terminals.size, 0)
    assert.deepEqual(await collect(index), [])
    await index.insert(entry(42))
    assert.deepEqual(await collect(index), [42])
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
