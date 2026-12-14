import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestTree } from '../test-support/tree.mjs'
import { MemoryDisk } from '../test-support/memory-disk.mjs'
import { waitForIndex } from './benchmarks/shared/wait-for-index.mjs'

const scope = { storage: 'bench', database: 'app', array: 'items' }

test('native leaf metadata follows creation, mutation and hydration', async () => {
    const tree = await createTestTree({ persistence: new MemoryDisk(), size: 8, leafSize: 8 })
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
