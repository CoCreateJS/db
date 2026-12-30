import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestTree } from '../test-support/tree.mjs'
import { getEvaluationPaths, indexValues, Leaves } from '../src/server/trees/tree/leaves.js'
import { resolveValues } from '../src/evaluate.js'
import { waitForIndex } from './benchmarks/shared/wait-for-index.mjs'

const route = { organizationId: 'stored-evaluation', storage: 'test', database: 'app', array: 'items' }

async function create(tree, value) {
    const response = await tree.execute({ ...route, execute: 'object.create', object: value })
    assert.equal(response.success, true, response.error?.join('; '))
    return response.object
}

async function read(tree, uuid, extra = {}) {
    const response = await tree.execute({ ...route, ...extra, execute: 'object.read', object: { uuid } })
    assert.equal(response.success, true, response.error?.join('; '))
    return response.object[0]
}

test('Leaf records structured and string expressions and resolves them on cloned reads', async () => {
    const tree = await createTestTree()
    const [leaf] = await create(tree, {
        total: { $evaluate: { $add: [2, 3] } },
        label: '$evaluate("$payload.n")',
        ordinary: 'contains $evaluate text',
        nested: [{ price: { $evaluate: { $multiply: [3, 4] } } }]
    })
    assert.deepEqual(leaf.getData().evaluate, ['total', 'label', 'nested[0].price'])

    const first = await read(tree, leaf.uuid, { n: 6 })
    const second = await read(tree, leaf.uuid, { n: 9 })
    assert.equal(first.total, 5)
    assert.equal(first.label, 6)
    assert.equal(first.nested[0].price, 12)
    assert.equal(first.ordinary, 'contains $evaluate text')
    assert.equal(second.label, 9)
    assert.deepEqual(leaf.total, { $evaluate: { $add: [2, 3] } })
    assert.deepEqual(leaf.nested[0].price, { $evaluate: { $multiply: [3, 4] } })
})

test('expression-only updates remain visible, and removing the final expression clears Leaf metadata', async () => {
    const tree = await createTestTree()
    const [leaf] = await create(tree, { total: { $evaluate: { $add: [2, 3] } } })
    const initialRevision = leaf.getData().evaluate
    const changed = await tree.execute({ ...route, execute: 'object.update', object: {
        uuid: leaf.uuid, '$set.total.$evaluate': { $add: [7, 8] }
    } })
    assert.equal(changed.success, true, changed.error?.join('; '))
    assert.deepEqual(leaf.getData().evaluate, initialRevision)
    assert.deepEqual(leaf.total, { $evaluate: { $add: [7, 8] } })
    assert.equal((await read(tree, leaf.uuid)).total, 15)

    const removed = await tree.execute({ ...route, execute: 'object.update', object: { uuid: leaf.uuid, total: 4 } })
    assert.equal(removed.success, true, removed.error?.join('; '))
    assert.equal(leaf.getData().evaluate, undefined)
    assert.equal((await read(tree, leaf.uuid)).total, 4)

    const added = await tree.execute({ ...route, execute: 'object.update', object: {
        uuid: leaf.uuid, total: { $evaluate: { $multiply: [4, 5] } }
    } })
    assert.equal(added.success, true, added.error?.join('; '))
    assert.deepEqual(leaf.getData().evaluate, ['total'])
    assert.equal((await read(tree, leaf.uuid)).total, 20)
})

test('array insertion keeps expression metadata aligned with shifted indices', async () => {
    const tree = await createTestTree()
    const [leaf] = await create(tree, { items: [{ price: { $evaluate: { $add: [1, 2] } } }] })
    assert.deepEqual(leaf.getData().evaluate, ['items[0].price'])
    const updated = await tree.execute({ ...route, execute: 'object.update', object: {
        uuid: leaf.uuid, '$splice.items': [0, 0, { price: { $evaluate: { $add: [10, 20] } } }]
    } })
    assert.equal(updated.success, true, updated.error?.join('; '))
    assert.deepEqual(leaf.getData().evaluate, ['items[0].price', 'items[1].price'])
    assert.deepEqual((await read(tree, leaf.uuid)).items.map(item => item.price), [30, 3])
})

test('serialized Leaf metadata restores and evaluates after cold hydration', async () => {
    const tree = await createTestTree()
    const [leaf] = await create(tree, { value: { $evaluate: '$payload.value' } })
    const resource = JSON.parse(JSON.stringify(leaf.getData()))
    const leaves = new Leaves({ persistence: async () => resource })
    leaves.belongs = () => true
    const cold = await leaves.get(leaf.uuid)
    assert.deepEqual(getEvaluationPaths(cold), ['value'])
    assert.deepEqual(cold.value, { $evaluate: '$payload.value' })
    const result = await resolveValues(structuredClone(cold), getEvaluationPaths(cold), { value: 42 })
    assert.equal(result.value, 42)
    assert.deepEqual(cold.value, { $evaluate: '$payload.value' })
})

test('persistence receives expression-only changes in the existing Leaf envelope', async () => {
    const stored = new Map()
    const persistence = { async execute(request) {
        if (request.operation === 'write' && request.kind === 'leaf')
            stored.set(request.uuid, JSON.parse(JSON.stringify(request.data.getData())))
    } }
    const tree = await createTestTree({ persistence })
    const [leaf] = await create(tree, { value: { $evaluate: { $add: [1, 2] } } })
    await waitForIndex(tree)
    assert.deepEqual(stored.get(leaf.uuid).evaluate, ['value'])
    const updated = await tree.execute({ ...route, execute: 'object.update', object: {
        uuid: leaf.uuid, '$set.value.$evaluate': { $add: [5, 6] }
    } })
    assert.equal(updated.success, true, updated.error?.join('; '))
    await waitForIndex(tree)
    assert.deepEqual(stored.get(leaf.uuid).evaluate, ['value'])
    assert.deepEqual(stored.get(leaf.uuid).object.value, { $evaluate: { $add: [5, 6] } })
})

test('filter evaluation sees resolved fields and reuses the response snapshot', async () => {
    const tree = await createTestTree()
    const [leaf] = await create(tree, { total: { $evaluate: { $add: [2, 3] } } })
    const response = await tree.execute({ ...route, execute: 'object.read', object: { uuid: leaf.uuid }, filter: {
        evaluate: '$payload.accept', limit: 0
    }, accept: true })
    assert.equal(response.success, true, response.error?.join('; '))
    assert.equal(response.object.length, 1)
    assert.equal(response.object[0].total, 5)
    assert.deepEqual(leaf.total, { $evaluate: { $add: [2, 3] } })
})

test('filter.evaluate keeps strict-true inclusion and projection follows resolution', async () => {
    const tree = await createTestTree()
    const [leaf] = await create(tree, { value: { $evaluate: { $add: [2, 3] } }, hidden: 'stored' })
    for (const [accept, count] of [[true, 1], [false, 0], [1, 0], ['true', 0], [null, 0]]) {
        const response = await tree.execute({ ...route, execute: 'object.read', object: { uuid: leaf.uuid }, accept,
            filter: { evaluate: '$payload.accept', key: 'value', limit: 0 } })
        assert.equal(response.success, true, response.error?.join('; '))
        assert.equal(response.object.length, count)
        if (count) assert.equal(response.object[0].value, 5)
    }
})

test('native queries select stored expression wrappers before resolving values', async () => {
    const tree = await createTestTree()
    const wrapper = { $evaluate: { $add: [2, 3] } }
    const [structured] = await create(tree, { total: wrapper })
    const [other] = await create(tree, { total: { $evaluate: { $add: [4, 5] } } })
    const [string] = await create(tree, { total: '$evaluate(5)' })
    const [scalar] = await create(tree, { total: 5 })
    await waitForIndex(tree)
    async function ids(query) {
        const response = await tree.execute({ ...route, execute: 'object.read', filter: { query, limit: 0 } })
        assert.equal(response.success, true, response.error?.join('; '))
        return response.object.map(row => row.uuid).sort()
    }
    assert.deepEqual(await ids({ total: { $type: 'evaluate' } }), [structured.uuid, other.uuid].sort())
    assert.deepEqual(await ids({ total: { $eq: wrapper } }), [structured.uuid])
    assert.deepEqual(await ids({ total: { $in: [wrapper] } }), [structured.uuid])
    assert.deepEqual(await ids({ total: { $type: 'string' } }), [string.uuid])
    assert.deepEqual(await ids({ total: 5 }), [scalar.uuid])
    assert.deepEqual(await ids({ 'total.$evaluate.$add[0]': 2 }), [structured.uuid])
})

test('selective mutations preserve expression boundaries and metadata', async () => {
    const tree = await createTestTree()
    const [leaf] = await create(tree, { name: 'before', total: { $evaluate: { $add: [2, 3] } } })
    async function update(patch) {
        const response = await tree.execute({ ...route, execute: 'object.update', object: { uuid: leaf.uuid, ...patch } })
        assert.equal(response.success, true, response.error?.join('; '))
        await waitForIndex(tree)
    }
    await waitForIndex(tree)
    await update({ name: 'after' })
    assert.deepEqual(getEvaluationPaths(leaf), ['total'])
    await update({ '$set.total.$evaluate.$add[0]': 7 })
    assert.equal((await read(tree, leaf.uuid)).total, 10)
    await update({ '$set.total.description': 'ordinary' })
    assert.equal(getEvaluationPaths(leaf), undefined)
    assert.equal((await read(tree, leaf.uuid)).total.description, 'ordinary')
    await update({ '$unset.total.description': true })
    assert.deepEqual(getEvaluationPaths(leaf), ['total'])
    assert.equal((await read(tree, leaf.uuid)).total, 10)
    await update({ total: 4 })
    assert.equal(getEvaluationPaths(leaf), undefined)
    assert.equal((await read(tree, leaf.uuid)).total, 4)
})

test('Leaf indexing rejects enumerable accessors without invoking them', async () => {
    const tree = await createTestTree()
    let calls = 0
    const accessor = key => Object.defineProperty({}, key, {
        enumerable: true,
        get() { calls++; return 5 }
    })
    for (const value of [
        { nested: accessor('price') },
        { total: accessor('$evaluate') },
        { total: { $evaluate: accessor('$add') } }
    ]) {
        assert.throws(() => indexValues(value), /unsupported accessor/)
        assert.equal(calls, 0)
        const response = await tree.execute({ ...route, execute: 'object.create', object: value })
        assert.equal(response.success, false)
        assert.equal(calls, 0)
    }
})
