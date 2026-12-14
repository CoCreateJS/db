import test from 'node:test'
import assert from 'node:assert/strict'
import { waitForIndex, waitForCondition } from './benchmarks/shared/wait-for-index.mjs'
import DB from '../test-support/database.mjs'
import { MemoryDisk } from '../test-support/memory-disk.mjs'

test('configured platform storage scopes host lookups and requests without storage', async () => {
    const uuid = '019fd11122227a998ab2aabbccddeeff'
    const host = 'dev.example.org'
    const db = await DB({ organizationId: uuid, host }, { config: { storage: 'dev' } })
    try {
        const organizationId = uuid
        const created = await db.execute({
            execute: 'object.create', organizationId, array: 'organizations',
            object: { uuid, host: [{ name: 'dev.Example.org', storage: 'dev', database: 'app' }] }
        })
        assert.equal(created.success, true)
        assert.equal(created.storage, 'dev')
        assert.equal(created.database, 'app')
        await waitForIndex(db)
        const organization = await db.organizations.get({ host })
        assert.equal(organization.uuid, uuid)
        assert.equal(organization.uuid, created.object[0].uuid)

        const result = await db.execute({
            execute: 'object.read', organizationId, storage: 'production', array: 'organizations',
            filter: { query: { uuid } }
        })
        assert.equal(result.success, true)
        assert.equal(result.object.length, 0)
    } finally {
        await db.close()
    }
})

test('organization data uses separate trees and persistence directories', async () => {
    const persistence = new MemoryDisk()
    const db = await DB({}, { persistence })
    const platform = { organizationId: 'platform', storage: 'main', database: 'app', array: 'organizations' }
    const id = '507f1f77bcf86cd799439011'
    const record = await db.execute({ ...platform, execute: 'object.create', object: { uuid: id, name: 'Acme' } })
    assert.equal(record.success, true)
    const context = { organizationId: id, storage: 'main', database: 'app', array: 'products' }
    const result = await db.execute({ ...context, execute: 'object.create', object: { uuid: 'product' } })
    assert.equal(result.success, true, result.error?.join('; '))
    await waitForIndex(db)
    const config = JSON.parse(JSON.stringify(db.config))
    assert.equal(Object.hasOwn(config.roots, '$organizationId'), false)
    assert.equal(Object.hasOwn(config, 'leaves'), false)
    assert.equal((await db.execute({ ...platform, execute: 'object.read', object: { uuid: id } })).object[0].name, 'Acme')
    assert.equal((await db.execute({ ...context, execute: 'object.read', object: { uuid: id } })).object.length, 0)
    const platformTree = await db.organizations.get('platform')
    const organizationTree = await db.organizations.get(id)
    assert.notEqual(platformTree, organizationTree)
    assert.equal(Object.hasOwn(result.object[0], 'organizationId'), false)
    assert.equal(Object.hasOwn(platformTree, 'config'), false)
    assert.ok(Object.hasOwn(organizationTree.roots, 'storage'))
    await waitForIndex(db)
    assert.ok([...persistence.files.keys()].some(key => key.startsWith('platform/')))
    assert.ok([...persistence.files.keys()].some(key => key.startsWith(`${id}/`)))
    const reopened = await DB({}, { persistence, config })
    const restored = await reopened.execute({ ...context, execute: 'object.read', object: { uuid: 'product' } })
    assert.equal(restored.success, true, restored.error?.join('; '))
    assert.equal(restored.object[0].uuid, 'product')
    assert.equal((await reopened.execute({ ...platform, execute: 'object.read', object: { uuid: 'product' } })).object.length, 0)
    await db.close()
    await reopened.close()
})

test('arbitrary dynamic root names resolve generically at multiple depths', async () => {
    const db = await DB({}, { roots: {
        $tenant_id: {},
        $project_id: { parent: '$tenant_id' },
        object: { parent: '$project_id' }
    } })
    const context = { organizationId: 'organization', storage: 'test', database: 'app', tenant_id: 'tenant', project_id: 'project' }
    const creation = await db.execute({ ...context, execute: 'object.create', object: { uuid: 'item' } })
    assert.equal(creation.success, true, creation.error?.join('; '))
    await waitForIndex(db)
    const organization = await db.organizations.get('organization')
    assert.equal(organization.roots.$project_id.parent, organization.roots.$tenant_id.uuid)
    assert.equal((await db.execute({ ...context, execute: 'object.read', object: { uuid: 'item' } })).object.length, 1)
    assert.equal((await db.execute({ ...context, tenant_id: 'other', execute: 'object.read', object: { uuid: 'item' } })).object.length, 0)
    assert.equal((await db.execute({ ...context, project_id: 'other', execute: 'object.read', object: { uuid: 'item' } })).object.length, 0)
    assert.equal((await db.execute({ ...context, execute: 'object.read', filter: { query: {} } })).object.length, 1)
    await db.close()
})
