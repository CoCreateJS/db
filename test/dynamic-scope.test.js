import test from 'node:test'
import assert from 'node:assert/strict'
import { waitForIdle, waitForCondition } from './benchmarks/shared/wait-for-index.mjs'
import DB from '../test-support/database.mjs'

test('configured platform storage scopes host lookups and requests without storage', async () => {
    const uuid = '019fd11122227a998ab2aabbccddeeff'
    const host = 'dev.example.org'
    const db = await DB({ uuid, host }, { config: { storage: 'dev' } })
    try {
        const organization_id = uuid
        const created = await db.send({
            method: 'object.create', organization_id, array: 'organizations',
            object: { uuid, host: [{ name: 'dev.Example.org', storage: 'dev', database: 'app' }] }
        })
        assert.equal(created.success, true)
        assert.equal(created.storage, 'dev')
        assert.equal(created.database, 'app')
        await waitForIdle(db)
        const organization = await db.organizations.get({ host })
        assert.equal(organization.uuid, uuid)
        assert.equal(organization._id, created.object[0]._id)

        const result = await db.send({
            method: 'object.read', organization_id, storage: 'production', array: 'organizations',
            filter: { query: { uuid } }
        })
        assert.equal(result.success, true)
        assert.equal(result.object.length, 0)
    } finally {
        await db.close()
    }
})

test('organization data uses separate trees and persistence directories', async () => {
    const db = await DB()
    const platform = { organization_id: 'platform', storage: 'main', database: 'app', array: 'organizations' }
    const id = '507f1f77bcf86cd799439011'
    const record = await db.send({ ...platform, method: 'object.create', object: { uuid: id, name: 'Acme' } })
    assert.equal(record.success, true)
    const context = { organization_id: id, storage: 'main', database: 'app', array: 'products' }
    const result = await db.send({ ...context, method: 'object.create', object: { uuid: 'product' } })
    assert.equal(result.success, true, result.error?.join('; '))
    await waitForIdle(db)
    const config = JSON.parse(JSON.stringify(db.config))
    assert.equal(Object.hasOwn(config.roots, '$organization_id'), false)
    assert.equal(Object.hasOwn(config, 'leaves'), false)
    assert.equal((await db.send({ ...platform, method: 'object.read', object: { uuid: id } })).object[0].name, 'Acme')
    assert.equal((await db.send({ ...context, method: 'object.read', object: { uuid: id } })).object.length, 0)
    const platformTree = await db.organizations.get('platform')
    const organizationTree = await db.organizations.get(id)
    assert.notEqual(platformTree, organizationTree)
    assert.equal(Object.hasOwn(result.object[0], 'organization_id'), false)
    assert.equal(Object.hasOwn(platformTree, 'config'), false)
    assert.ok(Object.hasOwn(organizationTree.roots, 'storage'))
    await waitForIdle(db)
    const directories = await db.persistence.execute({ operation: 'list', kind: 'directory' })
    assert.ok(directories.includes('platform'))
    assert.ok(directories.includes(id))
    const reopened = await DB({}, { persistence: db.persistence, config })
    const restored = await reopened.send({ ...context, method: 'object.read', object: { uuid: 'product' } })
    assert.equal(restored.success, true, restored.error?.join('; '))
    assert.equal(restored.object[0].uuid, 'product')
    assert.equal((await reopened.send({ ...platform, method: 'object.read', object: { uuid: 'product' } })).object.length, 0)
    await db.close()
    await reopened.close()
})

test('arbitrary dynamic root names resolve generically at multiple depths', async () => {
    const db = await DB({}, { roots: {
        $tenant_id: {},
        $project_id: { parent: '$tenant_id' },
        object: { parent: '$project_id' }
    } })
    const context = { organization_id: 'organization', tenant_id: 'tenant', project_id: 'project' }
    const creation = await db.send({ ...context, method: 'object.create', object: { uuid: 'item' } })
    assert.equal(creation.success, true, creation.error?.join('; '))
    await waitForIdle(db)
    const organization = await db.organizations.get('organization')
    assert.equal(organization.roots.$project_id.parent, organization.roots.$tenant_id.uuid)
    assert.equal((await db.send({ ...context, method: 'object.read', object: { uuid: 'item' } })).object.length, 1)
    assert.equal((await db.send({ ...context, tenant_id: 'other', method: 'object.read', object: { uuid: 'item' } })).object.length, 0)
    assert.equal((await db.send({ ...context, project_id: 'other', method: 'object.read', object: { uuid: 'item' } })).object.length, 0)
    assert.equal((await db.send({ ...context, method: 'object.read', filter: { query: {} } })).object.length, 1)
    await db.close()
})
