import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestTree } from '../test-support/tree.mjs'
import { MemoryDisk } from '../test-support/memory-disk.mjs'
import { waitForIndex } from './benchmarks/shared/wait-for-index.mjs'

const scope = { organizationId: 'create-preparation-org', storage: 'test', database: 'app', array: 'items' }

test('batch create prepares each record once and retains independent index values', async () => {
    const persistence = new MemoryDisk()
    const tree = await createTestTree({ persistence })
    try {
        const traversals = { first: 0, second: 0 }
        const profile = (key, city) => new Proxy({ city }, {
            ownKeys(target) { traversals[key]++; return Reflect.ownKeys(target) }
        })
        const result = await tree.execute({ ...scope, execute: 'object.create', object: [
            { uuid: 'prepared-one', category: 'first', profile: profile('first', 'Lima'), items: [{ name: 'one' }] },
            { uuid: 'prepared-two', category: 'second', profile: profile('second', 'Cusco'), items: [{ name: 'two' }] }
        ] })
        assert.equal(result.success, true, result.error?.join('; '))
        assert.deepEqual(traversals, { first: 1, second: 1 }, 'each nested indexable record is traversed once during create preparation')

        await waitForIndex(tree)
        const first = await tree.execute({ ...scope, execute: 'object.read', filter: { query: { category: 'first', 'profile.city': 'Lima', 'items[0].name': 'one' }, limit: 0 } })
        const second = await tree.execute({ ...scope, execute: 'object.read', filter: { query: { category: 'second', 'profile.city': 'Cusco', 'items[0].name': 'two' }, limit: 0 } })
        assert.deepEqual(first.object.map(value => value.uuid), ['prepared-one'])
        assert.deepEqual(second.object.map(value => value.uuid), ['prepared-two'])

        const updated = await tree.execute({ ...scope, execute: 'object.update', object: { uuid: 'prepared-one', 'profile.city': 'Arequipa' } })
        assert.equal(updated.success, true, updated.error?.join('; '))
        await waitForIndex(tree)
        const oldValue = await tree.execute({ ...scope, execute: 'object.read', filter: { query: { 'profile.city': 'Lima' }, limit: 0 } })
        const newValue = await tree.execute({ ...scope, execute: 'object.read', filter: { query: { 'profile.city': 'Arequipa' }, limit: 0 } })
        assert.deepEqual(oldValue.object.map(value => value.uuid), [])
        assert.deepEqual(newValue.object.map(value => value.uuid), ['prepared-one'])
    } finally {
        await tree.close()
        await persistence.idle()
    }
})

test('batch validation still completes before any Leaf from the batch is published', async () => {
    const persistence = new MemoryDisk()
    const tree = await createTestTree({ persistence })
    try {
        const array = await tree.execute({ ...scope, execute: 'array.create', array: {
            name: scope.array, indexes: { slug: { unique: true } }
        } })
        assert.equal(array.success, true, array.error?.join('; '))
        const existing = await tree.execute({ ...scope, execute: 'object.create', object: { uuid: 'unique-existing', slug: 'taken' } })
        assert.equal(existing.success, true, existing.error?.join('; '))
        await waitForIndex(tree)

        const batch = await tree.execute({ ...scope, execute: 'object.create', object: [
            { uuid: 'unique-new', slug: 'available' },
            { uuid: 'unique-duplicate', slug: 'taken' }
        ] })
        assert.equal(batch.success, false)
        assert.match(batch.error.join('; '), /slug must be unique/)
        for (const uuid of ['unique-new', 'unique-duplicate']) {
            const read = await tree.execute({ ...scope, execute: 'object.read', object: { uuid } })
            assert.deepEqual(read.object, [], `failed validation did not publish ${uuid}`)
        }
    } finally {
        await tree.close()
        await persistence.idle()
    }
})

test('duplicate supplied UUIDs reject a batch before Leaf publication', async () => {
    const tree = await createTestTree()
    try {
        const result = await tree.execute({ ...scope, execute: 'object.create', object: [
            { uuid: 'duplicate-in-batch', label: 'first' },
            { uuid: 'duplicate-in-batch', label: 'second' }
        ] })
        assert.equal(result.success, false)
        assert.deepEqual(result.object, [])
        const existing = await tree.execute({ ...scope, execute: 'object.read', object: { uuid: 'duplicate-in-batch' } })
        assert.deepEqual(existing.object, [])
    } finally { await tree.close() }
})
