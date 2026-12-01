import test from 'node:test'
import assert from 'node:assert/strict'
import { Organization } from '../src/organization.js'
import { Trees } from '../src/trees/index.js'
import { emptyPersistence } from '../src/persistence.js'
import { MemoryDisk } from '../test-support/memory-disk.mjs'

const unresolved = () => ({
    storage: {},
    database: { parent: 'storage' },
    apis: { parent: 'database' },
    files: {}
})

test('organization resolves flat root names to stable UUID and parent references', async () => {
    const organization = await new Organization('roots-contract', {
        dispatch: async () => ({ trees: [] })
    }).init({ roots: unresolved() })

    const roots = organization.roots
    assert.deepEqual(Object.keys(roots), ['storage', 'database', 'apis', 'files'])
    for (const root of Object.values(roots)) assert.equal(typeof root.uuid, 'string')
    assert.equal(roots.storage.parent, undefined)
    assert.equal(roots.database.parent, roots.storage.uuid)
    assert.equal(roots.apis.parent, roots.database.uuid)
    assert.equal(roots.files.parent, undefined)
    assert.deepEqual(organization.db.root.get(), roots)
    assert.equal('config' in organization, false)
})

test('organization rejects unknown and cyclic root parents', async () => {
    const organization = new Organization('invalid-roots', { dispatch: async () => ({ trees: [] }) })
    await assert.rejects(organization.init({ roots: { database: { parent: 'missing' } } }), /Unknown parent root/)
    await assert.rejects(organization.init({ roots: { storage: { database: {} } } }), /Root storage must contain only uuid and parent/)
    await assert.rejects(organization.init({ roots: {
        storage: { parent: 'database' },
        database: { parent: 'storage' }
    } }), /Cyclic root configuration/)
})

test('flat root entries preserve named parent creation and CRUD resolution', async () => {
    const organizationId = 'flat-root-crud'
    const trees = new Trees({ persistence: emptyPersistence })
    const organization = await new Organization(organizationId, {
        persistence: emptyPersistence,
        dispatch: command => trees.execute({ ...command, organization_id: organizationId })
    }).init({ roots: {
        storage: {},
        database: { parent: 'storage' },
        array: { parent: 'database' },
        object: { parent: 'array' },
        index: { parent: 'array' }
    } })

    try {
        const envelope = {
            organization_id: organizationId,
            storage: 'production',
            database: 'app',
            array: 'products',
            method: 'object.create',
            object: { value: 'kept' }
        }
        const created = await organization.db.execute(envelope)
        assert.equal(created.success, true, created.error?.join('; '))
        assert.equal(created.object[0].value, 'kept')

        const read = await organization.db.execute({ ...envelope, method: 'object.read', object: { uuid: created.object[0].uuid } })
        assert.equal(read.success, true, read.error?.join('; '))
        assert.equal(read.object[0].value, 'kept')
        assert.equal(organization.roots.database.parent, organization.roots.storage.uuid)
        await assert.rejects(organization.db.root.execute({ operation: 'set', path: 'object', data: undefined }), /occupied root/)

        await organization.db.root.execute({ operation: 'set', path: 'event', data: { parent: organization.roots.array.uuid } })
        const event = await organization.db.execute({
            organization_id: organizationId, storage: 'production', database: 'app', array: 'products',
            method: 'event.create', event: { name: 'created-through-new-root' }
        })
        assert.equal(event.success, true, event.error?.join('; '))
        assert.ok(organization.roots.event.uuid)
    } finally {
        await trees.execute({ operation: 'close', organization_id: organizationId })
    }
})

test('persisted roots re-enter structural branches without a separate leaf catalog', async () => {
    const organizationId = 'cold-flat-roots'
    const persistence = new MemoryDisk()
    const roots = {
        storage: {}, database: { parent: 'storage' }, array: { parent: 'database' },
        object: { parent: 'array' }, index: { parent: 'array' }
    }
    const start = async () => {
        const trees = new Trees({ persistence })
        const organization = await new Organization(organizationId, {
            persistence,
            dispatch: command => trees.execute({ ...command, organization_id: organizationId })
        }).init({ roots })
        return { organization, trees }
    }

    let { organization, trees } = await start()
    const created = await organization.db.execute({
        organization_id: organizationId, storage: 'main', database: 'app', array: 'items',
        method: 'object.create', object: { uuid: 'cold-item', value: 42 }
    })
    assert.equal(created.success, true, created.error?.join('; '))
    const rootUuids = Object.fromEntries(Object.entries(organization.roots).map(([name, root]) => [name, root.uuid]))
    await trees.close()
    await persistence.idle()

    ;({ organization, trees } = await start())
    const read = await organization.db.execute({ organization_id: organizationId, method: 'object.read', object: { uuid: 'cold-item' } })
    assert.equal(read.success, true, read.error?.join('; '))
    assert.equal(read.object[0].value, 42)
    assert.deepEqual(Object.fromEntries(Object.entries(organization.roots).map(([name, root]) => [name, root.uuid])), rootUuids)
    await trees.close()
})
