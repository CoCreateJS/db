import test from 'node:test'
import assert from 'node:assert/strict'
import { createOrganization } from '../test-support/tree.mjs'
import { Trees } from '../src/server/trees/index.js'
import { emptyPersistence } from '../src/server/persistence/index.js'
import { MemoryDisk } from '../test-support/memory-disk.mjs'

const unresolved = () => ({
    storage: {},
    database: { parent: 'storage' },
    apis: { parent: 'database' },
    files: {}
})

test('organization resolves flat seed names to stable UUID and parent references', async () => {
    const organization = await createOrganization(new Trees(), 'seeds-contract', { seeds: unresolved() })

    const seeds = organization.seeds
    assert.deepEqual(Object.keys(seeds), ['storage', 'database', 'apis', 'files'])
    for (const seed of Object.values(seeds)) assert.equal(typeof seed.uuid, 'string')
    assert.equal(seeds.storage.parent, undefined)
    assert.equal(seeds.database.parent, seeds.storage.uuid)
    assert.equal(seeds.apis.parent, seeds.database.uuid)
    assert.equal(seeds.files.parent, undefined)
    assert.deepEqual(organization.db.seeds.get(), seeds)
    assert.equal('config' in organization, false)
})

test('organization rejects unknown and cyclic seed parents', async () => {
    const trees = new Trees()
    const initialize = seeds => createOrganization(trees, 'invalid-seeds', { seeds })
    await assert.rejects(initialize({ database: { parent: 'missing' } }), /Unknown parent seed/)
    await assert.rejects(initialize({ storage: { database: {} } }), /Seed storage must contain only uuid and parent/)
    await assert.rejects(initialize({
        storage: { parent: 'database' },
        database: { parent: 'storage' }
    }), /Cyclic seed configuration/)
})

test('flat seed entries preserve named parent creation and CRUD resolution', async () => {
    const organizationId = 'flat-seed-crud'
    const trees = new Trees({ persistence: emptyPersistence })
    const organization = await createOrganization(trees, organizationId, { seeds: {
        storage: {},
        database: { parent: 'storage' },
        array: { parent: 'database' },
        object: { parent: 'array' },
        index: { parent: 'array' }
    } })

    try {
        const envelope = {
            organizationId: organizationId,
            storage: 'production',
            database: 'app',
            array: 'products',
            execute: 'object.create',
            object: { value: 'kept' }
        }
        const created = await organization.db.execute(envelope)
        assert.equal(created.success, true, created.error?.join('; '))
        assert.equal(created.object[0].value, 'kept')

        const read = await organization.db.execute({ ...envelope, execute: 'object.read', object: { uuid: created.object[0].uuid } })
        assert.equal(read.success, true, read.error?.join('; '))
        assert.equal(read.object[0].value, 'kept')
        assert.equal(organization.seeds.database.parent, organization.seeds.storage.uuid)
        await assert.rejects(organization.db.seeds.execute({ operation: 'set', path: 'object', data: undefined }), /occupied seed/)

        await organization.db.seeds.execute({ operation: 'set', path: 'event', data: { parent: organization.seeds.array.uuid } })
        const event = await organization.db.execute({
            organizationId: organizationId, storage: 'production', database: 'app', array: 'products',
            execute: 'event.create', event: { name: 'created-through-new-seed' }
        })
        assert.equal(event.success, true, event.error?.join('; '))
        assert.ok(organization.seeds.event.uuid)
    } finally {
        await trees.close(organizationId)
    }
})

test('persisted seeds re-enter structural branches without a separate leaf catalog', async () => {
    const organizationId = 'cold-flat-seeds'
    const persistence = new MemoryDisk()
    const seeds = {
        storage: {}, database: { parent: 'storage' }, array: { parent: 'database' },
        object: { parent: 'array' }, index: { parent: 'array' }
    }
    const start = async () => {
        const trees = new Trees({ persistence })
        const organization = await createOrganization(trees, organizationId, { seeds })
        return { organization, trees }
    }

    let { organization, trees } = await start()
    const created = await organization.db.execute({
        organizationId: organizationId, storage: 'main', database: 'app', array: 'items',
        execute: 'object.create', object: { uuid: 'cold-item', value: 42 }
    })
    assert.equal(created.success, true, created.error?.join('; '))
    const seedUuids = Object.fromEntries(Object.entries(organization.seeds).map(([name, seed]) => [name, seed.uuid]))
    await trees.close()
    await persistence.idle()

    ;({ organization, trees } = await start())
    const read = await organization.db.execute({ organizationId: organizationId, execute: 'object.read', object: { uuid: 'cold-item' } })
    assert.equal(read.success, true, read.error?.join('; '))
    assert.equal(read.object[0].value, 42)
    assert.deepEqual(Object.fromEntries(Object.entries(organization.seeds).map(([name, seed]) => [name, seed.uuid])), seedUuids)
    await trees.close()
})
