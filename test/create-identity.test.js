import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestTree } from '../test-support/tree.mjs'
import { MemoryDisk } from '../test-support/memory-disk.mjs'
import { waitForIndex } from './benchmarks/shared/wait-for-index.mjs'
import { persistencePath } from '../src/server/persistence/index.js'

const path = { organizationId: 'identity-org', storage: 'test', database: 'app', array: 'items' }
const sproutUuid = persistencePath({ operation: 'read', kind: 'sprout', organizationId: 'standalone',
    seeds: { storage: path.storage, database: path.database, array: path.array } })
const execute = (tree, method, object, extra = {}) => tree.execute({ ...path, execute: `object.${method}`, object, ...extra })

test('UUID is the only generated document identity', async () => {
    const persistence = new MemoryDisk(), tree = await createTestTree({ persistence })
    try {
        const created = await execute(tree, 'create', [{ value: 1 }, { _id: null, value: 2 }])
        assert.equal(created.success, true, created.error?.join('; '))
        assert.ok(created.object.every(leaf => /^[a-f0-9]{32}$/.test(leaf.uuid)))
        assert.equal(Object.hasOwn(created.object[0], '_id'), false)
        assert.equal(created.object[1]._id, null)
        assert.deepEqual(created.awareness, [sproutUuid])
        assert.notEqual(created.awareness[0], created.object[0].parent)
    } finally { await tree.close(); await persistence.idle() }
})

test('ordinary updates and deletes select Leaf holders while upserts select the Sprout only when creating', async () => {
    const persistence = new MemoryDisk(), tree = await createTestTree({ persistence })
    try {
        const created = await execute(tree, 'create', { uuid: 'selector-leaf', value: 1 })
        assert.deepEqual(created.awareness, [sproutUuid])

        const updated = await execute(tree, 'update', { uuid: 'selector-leaf', value: 2 })
        assert.deepEqual(updated.awareness, ['selector-leaf'])

        const upserted = await execute(tree, 'update', { uuid: 'selector-upsert', value: 3 }, { upsert: true })
        assert.deepEqual(upserted.awareness, [sproutUuid])

        const upsertUpdated = await execute(tree, 'update', { uuid: 'selector-upsert', value: 4 }, { upsert: true })
        assert.deepEqual(upsertUpdated.awareness, ['selector-upsert'])

        const deleted = await execute(tree, 'delete', { uuid: 'selector-leaf' })
        assert.deepEqual(deleted.awareness, ['selector-leaf'])
    } finally { await tree.close(); await persistence.idle() }
})

test('_id is ordinary mutable, queryable, duplicate application data', async () => {
    const persistence = new MemoryDisk(), tree = await createTestTree({ persistence })
    try {
        const created = await execute(tree, 'create', [
            { uuid: 'first', _id: 'shared', value: 1 },
            { uuid: 'second', _id: 'shared', value: 2 }
        ])
        assert.equal(created.success, true, created.error?.join('; '))
        await waitForIndex(tree)
        const matches = await execute(tree, 'read', undefined, { filter: { query: { _id: 'shared' }, limit: 0 } })
        assert.equal(matches.object.length, 2)

        const updated = await execute(tree, 'update', { uuid: 'first', _id: 'changed' })
        assert.equal(updated.success, true, updated.error?.join('; '))
        assert.equal(updated.object[0]._id, 'changed')
        await waitForIndex(tree)
        assert.equal((await execute(tree, 'read', undefined, { filter: { query: { _id: 'changed' } } })).object[0].uuid, 'first')

        const deleted = await execute(tree, 'update', { uuid: 'first', $update: { $unset: { _id: true } } })
        assert.equal(deleted.success, true, deleted.error?.join('; '))
        assert.equal(Object.hasOwn(deleted.object[0], '_id'), false)
    } finally { await tree.close(); await persistence.idle() }
})

test('overlapping UUID upserts resolve to one resident leaf without duplicate identity errors', async () => {
    const persistence = new MemoryDisk(), tree = await createTestTree({ persistence })
    try {
        const results = await Promise.all(Array.from({ length: 32 }, (_, value) =>
            execute(tree, 'update', { uuid: 'shared-upsert', value }, { upsert: true })))
        assert.ok(results.every(result => result.success), results.flatMap(result => result.error ?? []).join('; '))
        const read = await execute(tree, 'read', { uuid: 'shared-upsert' })
        assert.equal(read.object.length, 1)
        const [leaf] = read.object
        assert.ok(leaf.parent)
        for (const result of results) {
            const expected = result.$update?.length ? result.$update.map(value => value.uuid) : [sproutUuid]
            assert.deepEqual(result.awareness, expected)
        }
        assert.ok(results.every(result => !result.awareness?.includes(leaf.parent)))
    } finally { await tree.close(); await persistence.idle() }
})
