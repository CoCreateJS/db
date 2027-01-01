import test from 'node:test'
import assert from 'node:assert/strict'
import validateIndexes from '../src/server/trees/validators.js'
import { validateQuery } from '../src/server/trees/query.js'
import { createTestTree } from '../test-support/tree.mjs'
import { MemoryDisk } from '../test-support/memory-disk.mjs'
import { waitForIndex } from './benchmarks/shared/wait-for-index.mjs'
import { treeContexts } from '../src/server/trees/tree/context.js'

const scope = { organizationId: 'standalone', storage: 'test', database: 'app', array: 'opaque-query' }
const binary = uuid => ({ $binary: uuid })

test('query normalization rejects reserved paths and marker operands through Boolean and nested conditions', () => {
    const invalid = [
        { 'src.$binary': 'private-id' },
        { 'src.$binary': { $exists: true } },
        { 'attachments[0].src.$binary': 'private-id' },
        { attachments: { $elemMatch: { 'src.$binary': 'private-id' } } },
        { attachments: { $elemMatch: { $binary: 'private-id' } } },
        { $and: [{ value: 1 }, { 'src.$binary': { $exists: false } }] },
        { $or: [{ value: 1 }, { 'src.$binary': 'private-id' }] },
        { $nor: [{ 'src.$binary': { $exists: true } }] },
        { $not: { 'attachments[0].src.$binary': 'private-id' } },
        { src: { nested: { $eq: binary('private-id') } } },
        { src: { $eq: binary('private-id') } },
        { src: { $ne: binary('private-id') } },
        { src: { $gt: binary('private-id') } },
        { src: { $in: ['ordinary', binary('private-id')] } },
        { src: { $nin: [binary('private-id')] } },
        { src: { $not: { $eq: binary('private-id') } } },
        { src: { $eq: { nested: [binary('private-id')] } } }
    ]
    for (const query of invalid) {
        assert.throws(() => validateQuery(query), /internal binary reference paths|not queryable values/)
    }
    for (const query of [
        { binary: 'ordinary value' },
        { description: 'binary[0]' },
        { nested: { binary: [1, 2, 3] } },
        { '$binaryValue': 'ordinary application property' }
    ]) assert.doesNotThrow(() => validateQuery(query))
})

test('array and UUID CRUD reject internal reference queries before touching records', async () => {
    const persistence = new MemoryDisk()
    const tree = await createTestTree({ persistence })
    try {
        const created = await tree.execute({ ...scope, execute: 'object.create', awaitIndex: true, object: {
            uuid: 'opaque-ordinary', binary: 'ordinary value', nested: { binary: [1, 2, 3] }
        } })
        assert.equal(created.success, true, created.error?.join('; '))
        const engine = [...tree.trees.values()].find(value => value.uuid.endsWith('/test/app/opaque-query/sprout.json'))
        await treeContexts.get(engine).createLeaf('object', { uuid: 'opaque-binary', src: binary('private-reference'), description: 'binary[0]' })
        await waitForIndex(tree)

        const originalPlanner = engine.planner
        let plannerCalls = 0
        engine.planner = (...args) => { plannerCalls++; return originalPlanner(...args) }
        const rejected = await tree.execute({ ...scope, execute: 'object.read', filter: {
            query: { 'src.$binary': { $exists: true } }, limit: 0
        } })
        assert.equal(rejected.success, false)
        assert.match(rejected.error.join('; '), /internal binary reference paths/)
        assert.equal(plannerCalls, 0, 'validation precedes stale or current index access')
        assert.equal(rejected.error.join('; ').includes('private-reference'), false)

        const direct = await tree.execute({ ...scope, execute: 'object.read', object: { uuid: 'opaque-binary' },
            filter: { query: { $and: [{ uuid: 'opaque-binary' }, { 'src.$binary': 'private-reference' }] }, limit: 0 } })
        assert.equal(direct.success, false)

        const before = (await tree.execute({ ...scope, execute: 'object.read', object: { uuid: 'opaque-binary' },
            filter: { key: { uuid: 1 }, limit: 0 } })).object[0]
        for (const execute of ['object.update', 'object.delete']) {
            const response = await tree.execute({ ...scope, execute,
                filter: { query: { $or: [{ uuid: 'opaque-ordinary' }, { 'src.$binary': 'private-reference' }] }, limit: 0 },
                object: { changed: true } })
            assert.equal(response.success, false, `${execute} rejected the unsafe predicate`)
        }
        const untouched = (await tree.execute({ ...scope, execute: 'object.read', object: { uuid: 'opaque-ordinary' } })).object[0]
        assert.equal(Object.hasOwn(untouched, 'changed'), false)
        const upsert = await tree.execute({ ...scope, execute: 'object.update', upsert: true,
            filter: { query: { 'src.$binary': { $exists: false } }, limit: 0 }, object: { uuid: 'must-not-upsert' } })
        assert.equal(upsert.success, false)
        const after = (await tree.execute({ ...scope, execute: 'object.read', object: { uuid: 'opaque-binary' },
            filter: { key: { uuid: 1 }, limit: 0 } })).object[0]
        assert.deepEqual(after, before)
        const absent = await tree.execute({ ...scope, execute: 'object.read', object: { uuid: 'must-not-upsert' } })
        assert.deepEqual(absent.object, [])

        for (const [query, expectedIds] of [
            [{ src: { $exists: true } }, ['opaque-binary']],
            [{ src: { $exists: false } }, ['opaque-ordinary']],
            [{ description: 'binary[0]' }, ['opaque-binary']],
            [{ binary: 'ordinary value' }, ['opaque-ordinary']],
            [{ 'nested.binary[0]': 1 }, ['opaque-ordinary']]
        ]) {
            const response = await tree.execute({ ...scope, execute: 'object.read', filter: {
                query, key: { uuid: 1 }, limit: 0
            } })
            assert.equal(response.success, true, response.error?.join('; '))
            assert.deepEqual(response.object.map(value => value.uuid), expectedIds)
        }
        assert.equal(persistence.events.some(event => event.startsWith('binary-')), false)
    } finally { await tree.close() }
})

test('unique definitions and values reject binary references before uniqueness lookup', async () => {
    let calls = 0
    const isUnique = async values => {
        calls++
        return Object.fromEntries(Object.keys(values).map(key => [key, true]))
    }
    assert.deepEqual(await validateIndexes({ name: 'ordinary' }, { name: { unique: true } }, { isUnique }), [])
    assert.equal(calls, 1)
    const duplicate = await validateIndexes({ name: 'ordinary' }, { name: { unique: true } }, {
        isUnique: async () => ({ name: false })
    })
    assert.deepEqual(duplicate, ['name must be unique'])

    for (const key of ['src.$binary', 'attachments[0].src.$binary']) {
        const errors = await validateIndexes({ src: binary('private-reference') }, { [key]: { unique: true } }, { isUnique })
        assert.ok(errors.some(error => error.includes('internal binary reference paths')))
    }
    for (const value of [binary('private-reference'), { nested: [binary('private-reference')] }]) {
        const errors = await validateIndexes({ value }, { value: { unique: true } }, { isUnique })
        assert.ok(errors.some(error => error.includes('persistent binary references')))
    }
    assert.equal(calls, 1, 'unsupported values never reach ordinary uniqueness lookup')
})

test('CRUD rejects unique binary paths and values while retaining ordinary unique fields', async () => {
    const persistence = new MemoryDisk()
    const tree = await createTestTree({ persistence })
    try {
        const array = await tree.execute({ ...scope, execute: 'array.create', array: {
            name: scope.array, indexes: { name: { unique: true } }
        } })
        assert.equal(array.success, true, array.error?.join('; '))
        const ordinary = await tree.execute({ ...scope, execute: 'object.create', object: { name: 'unique-name' } })
        assert.equal(ordinary.success, true, ordinary.error?.join('; '))

        const binaryArray = await tree.execute({ ...scope, array: 'binary-indexed', execute: 'array.create', array: {
            name: 'binary-indexed', indexes: { 'src.$binary': { unique: true } }
        } })
        assert.equal(binaryArray.success, true, binaryArray.error?.join('; '))
        const rejectedDefinition = await tree.execute({ ...scope, array: 'binary-indexed', execute: 'object.create',
            object: { src: binary('private-reference') } })
        assert.equal(rejectedDefinition.success, false)
        assert.match(rejectedDefinition.error.join('; '), /internal binary reference paths/)
        const rejectedNormalizedDefinition = await tree.execute({ ...scope, array: 'binary-indexed', execute: 'object.create',
            object: { uuid: 'unique-binary-not-published', src: { $binary: 0 }, $binary: [new Uint8Array([1])] } })
        assert.equal(rejectedNormalizedDefinition.success, false)
        assert.match(rejectedNormalizedDefinition.error.join('; '), /internal binary reference paths/)
        await waitForIndex(tree)
        await persistence.idle()
        assert.equal(persistence.readLeaf('unique-binary-not-published'), undefined)

        const valueArray = await tree.execute({ ...scope, array: 'binary-values', execute: 'array.create', array: {
            name: 'binary-values', indexes: { name: { unique: true } }
        } })
        assert.equal(valueArray.success, true, valueArray.error?.join('; '))
        const rejectedValue = await tree.execute({ ...scope, array: 'binary-values', execute: 'object.create',
            object: { name: binary('private-reference') } })
        assert.equal(rejectedValue.success, false)
        assert.match(rejectedValue.error.join('; '), /persistent binary references/)
        assert.equal(persistence.events.some(event => event.startsWith('binary-')), false)
    } finally { await tree.close() }
})
