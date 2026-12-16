import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestTree } from '../test-support/tree.mjs'
import { MemoryDisk } from '../test-support/memory-disk.mjs'
import { waitForIndex } from './benchmarks/shared/wait-for-index.mjs'

const scope = { storage: 'bench', database: 'app', array: 'items' }

test('native leaf metadata follows creation, mutation and hydration', async () => {
    const tree = await createTestTree({ persistence: new MemoryDisk(), config: { branch: { length: 8 }, root: { length: 8 } } })
    const execute = async (operation, object, context = {}) => {
        const result = await tree.execute({ ...scope, execute: 'object.' + operation, object, ...context })
        assert.equal(result.success, true, result.error?.join('; '))
        return result.object[0]
    }
    try {
        const start = Date.now()
        const leaf = await execute('create', { name: 'first' }, { by: 'explicit', userId: 'user', clientId: 'client', serverId: 'server' })
        const { uuid, parent } = leaf
        const created = { ...leaf.created }
        assert.equal(created.by, 'explicit')
        assert.ok(created.on >= start && created.on <= Date.now())
        assert.equal(leaf.updated, undefined)
        await waitForIndex(tree)
        const updated = await execute('update', { uuid, name: 'second' }, { userId: 'user', clientId: 'client', serverId: 'server' })
        assert.deepEqual(updated.created, created)
        assert.equal(updated.updated.by, 'user')
        assert.ok(updated.updated.on >= created.on)
        const metadata = { ...updated.updated }
        await waitForIndex(tree)
        const noop = await execute('update', { uuid, name: 'second' }, { by: 'other' })
        assert.deepEqual(noop.updated, metadata)
        await noop.setValue('name', 'third', { by: 'direct' })
        assert.equal(noop.updated.by, 'direct')
        assert.equal(await noop.delete('name', { by: 'delete' }), true)
        assert.equal(noop.updated.by, 'delete')
        assert.equal(noop.name, undefined)
        const final = { ...noop.updated }
        await waitForIndex(tree)
        await tree.harvest({ uuid: parent })
        const restored = await execute('read', { uuid })
        assert.deepEqual(restored.created, created)
        assert.deepEqual(restored.updated, final)
        assert.equal(restored.name, undefined)
        const result = await tree.execute({ ...scope, execute: 'object.read', filter: { query: { 'created.by': 'explicit', 'updated.by': 'delete' }, limit: 0 } })
        assert.equal(result.success, true)
        assert.deepEqual(result.object.map(item => item.uuid), [uuid])
    } finally { await tree.close() }
})

test('native creation preserves supplied metadata and resolves fallback identities', async () => {
    const tree = await createTestTree({ persistence: new MemoryDisk() })
    try {
        for (const [context, expected] of [[{ userId: 'user', clientId: 'client', serverId: 'server' }, 'user'], [{ clientId: 'client', serverId: 'server' }, 'client'], [{ serverId: 'server' }, 'server'], [{}, undefined]]) {
            const result = await tree.execute({ ...scope, execute: 'object.create', object: { created: { on: 123 } }, ...context })
            assert.equal(result.success, true, result.error?.join('; '))
            assert.equal(result.object[0].created.on, 123)
            assert.equal(result.object[0].created.by, expected)
            assert.equal(result.object[0].updated, undefined)
        }
        const result = await tree.execute({ ...scope, execute: 'object.update', upsert: true, clientId: 'client', object: { uuid: 'metadata-upsert', name: 'new', created: { on: 456, by: 'original' } } })
        assert.equal(result.success, true, result.error?.join('; '))
        assert.deepEqual(result.object[0].created, { on: 456, by: 'original' })
        assert.equal(result.object[0].updated, undefined)
    } finally { await tree.close() }
})

test('outgoing native modification metadata survives replication and stale reconciliation', async () => {
    const source = await createTestTree({ persistence: new MemoryDisk() })
    const target = await createTestTree({ persistence: new MemoryDisk() })
    const uuid = 'replicated-metadata'
    const execute = (tree, operation, object, context = {}) =>
        tree.execute({ ...scope, execute: 'object.' + operation, object, ...context })
    try {
        const created = await execute(source, 'create', { uuid, name: 'first' })
        assert.equal(created.success, true)
        const initial = await execute(target, 'create', { uuid, name: 'first', created: { ...created.object[0].created } })
        assert.equal(initial.success, true)
        const updated = await execute(source, 'update', { uuid, name: 'second' }, { by: 'origin' })
        assert.equal(updated.success, true)
        const metadata = { ...updated.object[0].updated }
        assert.equal(metadata.by, 'origin')
        assert.deepEqual(updated.$update[0].updated, metadata)
        const replicated = await execute(target, 'update', updated.$update[0], { by: 'receiver' })
        assert.equal(replicated.success, true, replicated.error?.join('; '))
        assert.equal(replicated.object[0].name, 'second')
        assert.deepEqual(replicated.object[0].updated, metadata)
        const stale = await execute(target, 'update', { uuid, name: 'older', extra: true,
            updated: { on: metadata.on - 1, by: 'older' } })
        assert.equal(stale.success, true)
        assert.equal(stale.object[0].name, 'second')
        assert.equal(stale.object[0].extra, true)
        assert.deepEqual(stale.object[0].updated, metadata)
        assert.equal(stale.$update[0]['updated.on'], metadata.on - 1)
        const noop = await execute(target, 'update', { uuid, name: 'second' }, { by: 'noop' })
        assert.equal(noop.success, true)
        assert.deepEqual(noop.object[0].updated, metadata)
        await waitForIndex(target)
        const indexed = await target.execute({ ...scope, execute: 'object.read',
            filter: { query: { 'updated.by': 'origin' }, limit: 0 } })
        assert.equal(indexed.success, true)
        assert.deepEqual(indexed.object.map(item => item.uuid), [uuid])
    } finally {
        await Promise.all([source.close(), target.close()])
    }
})
