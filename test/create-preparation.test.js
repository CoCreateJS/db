import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestTree } from '../test-support/tree.mjs'
import { MemoryDisk } from '../test-support/memory-disk.mjs'
import { persistencePath } from '../src/server/persistence/index.js'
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

test('incoming references are authorized before any Leaf or index is published', async () => {
    const persistence = new MemoryDisk()
    const tree = await createTestTree({ persistence })
    try {
        await waitForIndex(tree)
        await persistence.idle()
        const result = await tree.execute({ ...scope, execute: 'object.create', object: [
            { uuid: 'preflight-ordinary', label: 'must remain unpublished' },
            { uuid: 'preflight-unauthorized', src: { $binary: 'client-reference' } }
        ] })

        assert.equal(result.success, false)
        assert.match(result.error.join('; '), /unauthorized persistent binary reference/)
        assert.deepEqual(result.object, [])
        await waitForIndex(tree)
        await persistence.idle()
        assert.equal(tree.pendingIndexCount, 0)
        assert.equal(persistence.readLeaf('preflight-ordinary'), undefined)
        assert.equal(persistence.readLeaf('preflight-unauthorized'), undefined)
        for (const uuid of ['preflight-ordinary', 'preflight-unauthorized']) {
            const read = await tree.execute({ ...scope, execute: 'object.read', object: { uuid } })
            assert.deepEqual(read.object, [])
        }
        const malformed = await tree.execute({ ...scope, execute: 'object.create', object: [
            { uuid: 'malformed-batch-ordinary', label: 'must remain unpublished' },
            { uuid: 'malformed-batch-binary', src: { $binary: 0 }, $binary: [new Uint8Array([1]), new Uint8Array([2])] }
        ] })
        assert.equal(malformed.success, false)
        assert.match(malformed.error.join('; '), /unreferenced object binary section/)
        await waitForIndex(tree)
        await persistence.idle()
        assert.equal(persistence.readLeaf('malformed-batch-ordinary'), undefined)
        assert.equal(persistence.readLeaf('malformed-batch-binary'), undefined)
        const numeric = await tree.execute({ ...scope, execute: 'object.create', object: [
            { uuid: 'numeric-batch-ordinary', label: 'must remain unpublished' },
            { uuid: 'numeric-batch-binary', src: { $binary: 0 } }
        ] })
        assert.equal(numeric.success, false)
        assert.match(numeric.error.join('; '), /invalid persistent binary reference/)
        await waitForIndex(tree)
        await persistence.idle()
        assert.equal(persistence.readLeaf('numeric-batch-ordinary'), undefined)
        assert.equal(persistence.readLeaf('numeric-batch-binary'), undefined)
        assert.equal(persistence.events.some(event => event.startsWith('binary-')), false)
    } finally {
        await tree.close()
        await persistence.idle()
    }
})

test('valid binary inputs normalize and publish through managed persistence', async () => {
    const persistence = new MemoryDisk()
    const tree = await createTestTree({ persistence })
    try {
        const firstBytes = new Uint8Array([1, 2, 3])
        const backing = new ArrayBuffer(9)
        const secondBytes = new Uint8Array(backing, 3, 4)
        secondBytes.set([4, 5, 6, 7])
        const input = {
            uuid: 'binary-not-published',
            files: [{ src: { $binary: 0 } }, { preview: { $binary: 0 }, source: { $binary: 1 } }],
            $binary: [firstBytes, secondBytes]
        }
        const result = await tree.execute({ ...scope, execute: 'object.create', object: input })

        assert.equal(result.success, true, result.error?.join('; '))
        assert.equal(Object.hasOwn(input, '$binary'), false)
        assert.equal(typeof input.files[0].src.$binary, 'string')
        assert.equal(input.files[0].src.$binary, input.files[1].preview.$binary)
        assert.notEqual(input.files[0].src.$binary, input.files[1].source.$binary)
        assert.deepEqual([...secondBytes], [4, 5, 6, 7])
        await waitForIndex(tree)
        await persistence.idle()
        assert.equal(tree.pendingIndexCount, 0)
        assert.ok(persistence.readLeaf('binary-not-published'))
        assert.equal(persistence.events.filter(event => event === 'binary-write').length, 2)
        assert.ok(persistence.files.has(persistencePath({ operation: 'read', kind: 'binary', organizationId: 'standalone',
            seeds: { storage: scope.storage, database: scope.database, array: scope.array }, uuid: input.files[0].src.$binary })))
    } finally {
        await tree.close()
        await persistence.idle()
    }
})

test('mixed batches persist each binary resource before publishing its Leaf', async () => {
    const persistence = new MemoryDisk()
    const tree = await createTestTree({ persistence })
    try {
        const ordinary = { uuid: 'mixed-ordinary', label: 'not published' }
        const binary = { uuid: 'mixed-binary', src: { $binary: 0 }, $binary: [new Uint8Array([8])] }
        const result = await tree.execute({ ...scope, execute: 'object.create', object: [ordinary, binary] })

        assert.equal(result.success, true, result.error?.join('; '))
        await waitForIndex(tree)
        await persistence.idle()
        assert.ok(persistence.readLeaf('mixed-ordinary'))
        assert.ok(persistence.readLeaf('mixed-binary'))
        assert.equal(persistence.events.filter(event => event === 'binary-write').length, 1)
    } finally {
        await tree.close()
        await persistence.idle()
    }
})

test('upserts preserve creation and accept binary replacement on an existing UUID match', async () => {
    const persistence = new MemoryDisk()
    const tree = await createTestTree({ persistence })
    try {
        const ordinary = await tree.execute({ ...scope, execute: 'object.update', upsert: true,
            object: { uuid: 'ordinary-upsert', value: 1 } })
        assert.equal(ordinary.success, true, ordinary.error?.join('; '))

        const before = await tree.execute({ ...scope, execute: 'object.create', object: {
            uuid: 'upsert-existing', value: 'unchanged'
        } })
        assert.equal(before.success, true, before.error?.join('; '))

        for (const uuid of ['unsafe-upsert-new', 'upsert-existing']) {
            const result = await tree.execute({ ...scope, execute: 'object.update', upsert: true,
                object: { uuid, src: { $binary: 'untrusted-reference' } } })
            assert.equal(result.success, false)
            assert.match(result.error.join('; '), /unauthorized persistent binary reference/)
        }
        const binaryUpsert = await tree.execute({ ...scope, execute: 'object.update', upsert: true,
            object: { uuid: 'binary-upsert-new', src: { $binary: 0 }, $binary: [new Uint8Array([4])] } })
        assert.equal(binaryUpsert.success, true, binaryUpsert.error?.join('; '))
        assert.equal(binaryUpsert.object[0].src.$binary, 0)
        assert.deepEqual([...binaryUpsert.object[0].$binary[0]], [4])
        await waitForIndex(tree)
        await persistence.idle()
        assert.ok(persistence.readLeaf('binary-upsert-new'))
        const replacement = await tree.execute({ ...scope, execute: 'object.update', upsert: true,
            object: { uuid: 'upsert-existing', src: { $binary: 0 }, $binary: [new Uint8Array([5])] } })
        assert.equal(replacement.success, true, replacement.error?.join('; '))
        assert.equal(replacement.object[0].src.$binary, 0)
        assert.deepEqual([...replacement.object[0].$binary[0]], [5])
        assert.equal(persistence.events.filter(event => event === 'binary-write').length, 2)
        const unchanged = await tree.execute({ ...scope, execute: 'object.read', object: { uuid: 'upsert-existing' } })
        assert.equal(unchanged.object[0].value, 'unchanged')
        assert.equal(unchanged.object[0].src.$binary, 0)
        assert.deepEqual([...unchanged.object[0].$binary[0]], [5])
        const absent = await tree.execute({ ...scope, execute: 'object.read', object: { uuid: 'unsafe-upsert-new' } })
        assert.deepEqual(absent.object, [])
        const binaryAbsent = await tree.execute({ ...scope, execute: 'object.read', object: { uuid: 'binary-upsert-new' } })
        assert.equal(binaryAbsent.object[0].src.$binary, 0)
        assert.deepEqual([...binaryAbsent.object[0].$binary[0]], [4])
    } finally { await tree.close() }
})

test('trusted mutation replay retains stored binary-reference behavior', async () => {
    const persistence = new MemoryDisk()
    const tree = await createTestTree({ persistence })
    try {
        await persistence.execute({ ...scope, organizationId: 'standalone', operation: 'write', kind: 'binary', uuid: 'persisted-resource-id',
            seeds: { storage: scope.storage, database: scope.database, array: scope.array }, data: Uint8Array.from([6, 7]) })
        const created = await tree.execute({ ...scope, execute: 'object.create', object: { uuid: 'trusted-replay', label: 'before' } })
        assert.equal(created.success, true, created.error?.join('; '))
        const replay = await tree.execute({ ...scope, execute: 'object.update', $update: [
            { uuid: 'trusted-replay', src: { $binary: 'persisted-resource-id' } }
        ] })
        assert.equal(replay.success, true, replay.error?.join('; '))
        assert.equal(replay.object[0].src.$binary, 0)
        assert.deepEqual([...replay.object[0].$binary[0]], [6, 7])
    } finally { await tree.close() }
})

test('mixed multi-object updates apply ordinary and binary entries in sequence', async () => {
    const persistence = new MemoryDisk()
    const tree = await createTestTree({ persistence })
    try {
        const created = await tree.execute({ ...scope, execute: 'object.create', object: [
            { uuid: 'update-preflight-ordinary', value: 'before' },
            { uuid: 'update-preflight-binary', value: 'keep' }
        ] })
        assert.equal(created.success, true, created.error?.join('; '))
        const result = await tree.execute({ ...scope, execute: 'object.update', object: [
            { uuid: 'update-preflight-ordinary', value: 'after' },
            { uuid: 'update-preflight-binary', src: { $binary: 0 }, $binary: [Uint8Array.from([1])] }
        ] })
        assert.equal(result.success, true, result.error?.join('; '))
        assert.equal(persistence.events.filter(event => event === 'binary-write').length, 1)
        const unchanged = await tree.execute({ ...scope, execute: 'object.read', object: { uuid: 'update-preflight-ordinary' } })
        assert.equal(unchanged.object[0].value, 'after')
        const binary = await tree.execute({ ...scope, execute: 'object.read', object: { uuid: 'update-preflight-binary' } })
        assert.equal(binary.object[0].src.$binary, 0)
        assert.deepEqual([...binary.object[0].$binary[0]], [1])
    } finally { await tree.close() }
})
