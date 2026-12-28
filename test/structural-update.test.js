import test from 'node:test'
import assert from 'node:assert/strict'
import DB from '../src/server/index.js'
import { createTestTree } from '../test-support/tree.mjs'

test('named array upserts accept unchanged names and reject actual renames', async () => {
    const db = await DB.init({}, { prompt: false, persistence: false })
    const organizationId = 'structural-update-org'
    const run = payload => db.execute({ organizationId, ...payload }, { send: false })
    const upsert = () => run({ execute: 'db.array.update', storage: 'test', database: 'app',
        array: [{ name: 'items' }], upsert: true, awaitIndex: true })

    try {
        const created = await upsert()
        assert.equal(created.success, true, created.error?.join('; '))
        const array = created.array[0]
        const child = await run({ execute: 'db.object.create', storage: 'test', database: 'app', array: 'items',
            object: { uuid: 'structural-child', value: 'retained' } })
        assert.equal(child.success, true, child.error?.join('; '))

        for (const result of [await upsert(),
            await run({ execute: 'db.array.update', storage: 'test', database: 'app', array: { name: 'items' } }),
            await run({ execute: 'db.array.update', storage: 'test', database: 'app',
                array: { name: 'items', description: 'first' } }),
            await run({ execute: 'db.array.update', storage: 'test', database: 'app',
                array: { uuid: array.uuid, description: 'second' } })]) {
            assert.equal(result.success, true, result.error?.join('; '))
            assert.equal(result.array[0].uuid, array.uuid)
        }

        const rename = await run({ execute: 'db.array.update', storage: 'test', database: 'app',
            array: { uuid: array.uuid, name: 'renamed' } })
        assert.equal(rename.success, false)
        assert.match(rename.error?.join('; ') ?? '', /Seed rename not supported yet/)

        const definitions = await run({ execute: 'db.array.read', storage: 'test', database: 'app',
            filter: { query: {}, limit: 0 } })
        assert.equal(definitions.success, true, definitions.error?.join('; '))
        assert.equal(definitions.array.filter(item => item.name === 'items').length, 1)
        assert.equal(definitions.array.some(item => item.name === 'renamed'), false)
        assert.equal(definitions.array.find(item => item.name === 'items').uuid, array.uuid)

        const existingChild = await run({ execute: 'db.object.read', storage: 'test', database: 'app', array: 'items',
            object: { uuid: 'structural-child' } })
        assert.equal(existingChild.success, true, existingChild.error?.join('; '))
        assert.equal(existingChild.object[0].value, 'retained')
    } finally {
        await db.trees.close()
    }
})

test('other structural seed types accept an unchanged name by resolved identity', async () => {
    const tree = await createTestTree()
    const scope = { organizationId: 'structural-update-types-org' }
    const run = payload => tree.execute({ ...scope, ...payload })
    try {
        const storage = await run({ execute: 'storage.create', storage: { name: 'test' } })
        assert.equal(storage.success, true, storage.error?.join('; '))
        const database = await run({ execute: 'database.create', storage: 'test', database: { name: 'app' } })
        assert.equal(database.success, true, database.error?.join('; '))

        for (const [seed, record, parent] of [
            ['storage', storage.storage[0], {}],
            ['database', database.database[0], { storage: 'test' }]
        ]) {
            const update = await run({ execute: `${seed}.update`, ...parent,
                [seed]: { uuid: record.uuid, name: record.name, label: 'preserved' } })
            assert.equal(update.success, true, `${seed}: ${update.error?.join('; ')}`)
            assert.equal(update[seed][0].uuid, record.uuid)

            const rename = await run({ execute: `${seed}.update`, ...parent,
                [seed]: { uuid: record.uuid, name: 'renamed' } })
            assert.equal(rename.success, false)
            assert.match(rename.error?.join('; ') ?? '', /Seed rename not supported yet/)
        }
    } finally {
        await tree.close()
    }
})
