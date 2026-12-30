import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestTree } from '../test-support/tree.mjs'
import { MemoryDisk } from '../test-support/memory-disk.mjs'
import { waitForIndex } from './benchmarks/shared/wait-for-index.mjs'

const route = { organizationId: 'native-update-integration', storage: 'test', database: 'app', array: 'items' }

async function create(tree, object) {
    const result = await tree.execute({ ...route, execute: 'object.create', object })
    assert.equal(result.success, true, result.error?.join('; '))
    return result.object[0]
}

async function read(tree, uuid, filter) {
    const result = await tree.execute({ ...route, execute: 'object.read', object: { uuid }, ...(filter ? { filter } : {}) })
    assert.equal(result.success, true, result.error?.join('; '))
    return result.object[0]
}

test('native splice and slice flow through DB mutation, indexes, persistence, and hydration', async () => {
    const persistence = new MemoryDisk()
    const tree = await createTestTree({ persistence, config: { branch: { length: 4 }, root: { length: 4 } } })
    try {
        const leaf = await create(tree, { uuid: 'native-slice-splice-leaf', values: [1, 3, 5], nested: { values: [10, 20, 30] } })

        const splice = await tree.execute({ ...route, execute: 'object.update', object: {
            uuid: leaf.uuid, '$splice.values': [1, 0, 2]
        } })
        assert.equal(splice.success, true, splice.error?.join('; '))
        assert.deepEqual(splice.object[0].values, [1, 2, 3, 5])
        assert.equal(splice.$update[0].uuid, leaf.uuid)
        assert.deepEqual(splice.$update[0]['$splice.values'], [1, 0, 2])

        const slice = await tree.execute({ ...route, execute: 'object.update', object: {
            uuid: leaf.uuid, '$slice.nested.values': [1, 3]
        } })
        assert.equal(slice.success, true, slice.error?.join('; '))
        assert.deepEqual(slice.object[0].nested.values, [20, 30])
        assert.equal(slice.$update[0].uuid, leaf.uuid)
        assert.deepEqual(slice.$update[0]['$slice.nested.values'], [1, 3])

        await waitForIndex(tree)
        const foundInsertedValue = await tree.execute({ ...route, execute: 'object.read', filter: { query: { values: { $in: [2] } }, limit: 0 } })
        assert.equal(foundInsertedValue.success, true, foundInsertedValue.error?.join('; '))
        assert.deepEqual(foundInsertedValue.object.map(item => item.uuid), [leaf.uuid])
        const foundSlicedValue = await tree.execute({ ...route, execute: 'object.read', filter: { query: { 'nested.values[0]': 20 }, limit: 0 } })
        assert.equal(foundSlicedValue.success, true, foundSlicedValue.error?.join('; '))
        assert.deepEqual(foundSlicedValue.object.map(item => item.uuid), [leaf.uuid])
        const removedSlicedValue = await tree.execute({ ...route, execute: 'object.read', filter: { query: { 'nested.values[0]': 10 }, limit: 0 } })
        assert.equal(removedSlicedValue.success, true, removedSlicedValue.error?.join('; '))
        assert.deepEqual(removedSlicedValue.object, [])

        await persistence.idle()
        const persisted = JSON.parse(persistence.readLeaf(leaf.uuid))
        assert.deepEqual(persisted.object.values, [1, 2, 3, 5])
        assert.deepEqual(persisted.object.nested.values, [20, 30])

        await tree.harvest({ uuid: leaf.parent })
        const hydrated = await read(tree, leaf.uuid)
        assert.deepEqual(hydrated.values, [1, 2, 3, 5])
        assert.deepEqual(hydrated.nested.values, [20, 30])
        const coldIndex = await tree.execute({ ...route, execute: 'object.read', filter: { query: { values: { $in: [2] } }, limit: 0 } })
        assert.equal(coldIndex.success, true, coldIndex.error?.join('; '))
        assert.deepEqual(coldIndex.object.map(item => item.uuid), [leaf.uuid])
    } finally {
        await tree.close()
    }
})

test('native slice retains stored evaluation metadata for surviving array positions', async () => {
    const tree = await createTestTree()
    try {
        const leaf = await create(tree, { items: [
            { price: { $evaluate: { $add: [1, 1] } } },
            { price: { $evaluate: { $add: [2, 2] } } },
            { price: { $evaluate: { $add: [3, 3] } } }
        ] })
        const result = await tree.execute({ ...route, execute: 'object.update', object: {
            uuid: leaf.uuid, '$slice.items': [1, 3]
        } })
        assert.equal(result.success, true, result.error?.join('; '))
        assert.deepEqual(leaf.getData().evaluate, ['items[0].price', 'items[1].price'])
        assert.deepEqual((await read(tree, leaf.uuid)).items.map(item => item.price), [4, 6])
        assert.deepEqual(result.$update[0]['$slice.items'], [1, 3])
        assert.equal(result.$update[0].uuid, leaf.uuid)
    } finally {
        await tree.close()
    }
})

test('DB returns native mutation envelopes that the existing propagation path can replay', async () => {
    const source = await createTestTree()
    const destination = await createTestTree()
    try {
        const leaf = await create(source, { uuid: 'native-splice-propagation-leaf', values: [1, 3] })
        await create(destination, { uuid: leaf.uuid, values: [1, 3] })
        const changed = await source.execute({ ...route, execute: 'object.update', object: {
            uuid: leaf.uuid, '$splice.values': [1, 0, 2]
        } })
        assert.equal(changed.success, true, changed.error?.join('; '))
        assert.deepEqual(changed.$update[0], {
            '$splice.values': [1, 0, 2], updated: changed.$update[0].updated, uuid: leaf.uuid
        })

        const propagated = await destination.execute({ ...route, execute: 'object.update', object: changed.$update[0] })
        assert.equal(propagated.success, true, propagated.error?.join('; '))
        assert.deepEqual(propagated.object[0].values, [1, 2, 3])
    } finally {
        await Promise.all([source.close(), destination.close()])
    }
})
