import test from 'node:test'
import assert from 'node:assert/strict'
import { Branches } from '../src/server/trees/tree/branches.js'
import RootBranch from '../src/server/trees/tree/rootBranch.js'

function fixture() {
    const index = new Branches(8, null, 'value', 4, undefined, { independent: true })
    const root = new RootBranch(8).initializeSource(index)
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
    assert.equal(index.rootBranch, undefined)
    assert.deepEqual(await collect(index), [])
    for (let i = 1; i <= 80; i++) await index.insert(entry(i))
    assert.deepEqual(await collect(index, 25, 35), Array.from({length: 11}, (_, i) => i + 25))
    assert.deepEqual(root.metadata(), { count: 80, min: 1, max: 80 })
    assert.ok(root.rootBranch.branches)
    for (const branch of root.terminals.values()) assert.equal(branch.parent, null)
})

test('duplicate values, lookup, movement and empty index recreation', async () => {
    const { index, root } = fixture()
    const entries = Array.from({length: 20}, (_, i) => entry(5, i))
    for (const item of entries) await index.insert(item)
    assert.equal((await collect(index, 5, 5)).length, 20)
    for (const item of entries) assert.equal(await index.lookup(item.value, item.uuid), item)
    await index.move(entries[0], 9, () => { entries[0].value = 9 })
    assert.equal(await index.lookup(9, entries[0].uuid), entries[0])
    for (const item of entries) await index.remove(item)
    assert.deepEqual(root.metadata(), { count: 0, min: undefined, max: undefined })
    assert.deepEqual(await collect(index), [])
    await index.insert(entry(42))
    assert.deepEqual(await collect(index), [42])
})
