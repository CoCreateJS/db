import test from 'node:test'
import assert from 'node:assert/strict'
import { createRuntime } from '../test-support/runtime.mjs'
import { MemoryDisk } from '../test-support/memory-disk.mjs'
import { waitForIdle } from './benchmarks/shared/wait-for-index.mjs'

const roots = () => ({
    storage: {}, database: { parent: 'storage' }, array: { parent: 'database' },
    object: { parent: 'array' }, index: { parent: 'array' }
})

test('DB resolves tenant roots from the platform organization using payload organizationId', async () => {
    const persistence = new MemoryDisk()
    const platformId = 'platform'
    const tenantId = 'tenant-1'
    const db = await createRuntime({ organizationId: platformId }, { persistence })
    try {
        const platform = await db.organizations.get(platformId)
        assert.ok(platform.roots.storage.uuid)
        assert.deepEqual(platform.persistence, [])
        assert.equal('config' in platform, false)
        assert.equal('memory' in platform, false)
        assert.equal('path' in platform, false)
        assert.equal('persistenceResource' in platform, false)
        assert.equal(typeof platform.db.execute, 'function')
        assert.equal(typeof platform.db.root.get, 'function')

        const platformWrite = await db.execute({
            organizationId: platformId, storage: 'production', database: 'app', array: 'organizations',
            execute: 'object.create', object: { uuid: tenantId, _id: tenantId, name: 'Tenant',
                host: [{ name: 'tenant.example.com', storage: 'development', database: 'site' }], roots: roots() }
        })
        assert.equal(platformWrite.success, true, platformWrite.error?.join('; '))
        await waitForIdle(db)

        const created = await db.execute({
            organizationId: tenantId, storage: 'production', database: 'app', array: 'products',
            execute: 'object.create', object: { value: 'resolved' }
        })
        assert.equal(created.success, true, created.error?.join('; '))
        const organization = await db.organizations.get(tenantId)
        assert.equal(await db.organizations.get({ host: 'tenant.example.com' }), organization)
        assert.equal(organization._id, tenantId)
        assert.ok(organization.roots.storage.uuid)
        assert.ok(organization.roots.object.uuid)
        assert.equal('config' in organization, false)
        await waitForIdle(db)
        const platformRecord = await db.execute({
            organizationId: platformId, storage: 'production', database: 'app', array: 'organizations',
            execute: 'object.read', filter: { query: { _id: tenantId }, limit: 1 }
        })
        assert.ok(platformRecord.object[0]?.roots?.object?.uuid, 'resolved roots are saved to the platform organization record')

        const missing = await db.execute({
            organizationId: 'unknown-tenant', storage: 'production', database: 'app', array: 'products',
            execute: 'object.read', filter: { query: {} }
        })
        assert.equal(missing.success, false)
        assert.match(missing.error.join('; '), /Organization not found/)
        assert.equal((await db.execute({
            organizationId: tenantId, storage: 'production', database: 'app', array: 'products',
            execute: 'object.read', object: { uuid: created.object[0].uuid }
        })).object[0].value, 'resolved')

        const hosted = await db.execute({
            organizationId: tenantId, host: 'tenant.example.com', array: 'hosted',
            execute: 'object.create', object: { value: 'host-routed' }
        })
        assert.equal(hosted.success, true, hosted.error?.join('; '))
        assert.equal(hosted.storage, 'development')
        assert.equal(hosted.database, 'site')
    } finally {
        await db.close()
        await persistence.idle()
    }
})

test('DB resolves optional persistence API records inside the organization context', async () => {
    const persistence = new MemoryDisk()
    const tenantId = 'tenant-persistence'
    const rootsConfig = roots()
    const seed = await createRuntime({}, { persistence, roots: rootsConfig })
    const platformId = 'platform-persistence'
    try {
        const saved = await seed.execute({
            organizationId: tenantId, storage: 'production', database: tenantId, array: 'apis',
            execute: 'object.create', object: { name: 'archive', type: 'persistence', enabled: true, endpoint: 's3://example' }
        })
        assert.equal(saved.success, true, saved.error?.join('; '))
        await waitForIdle(seed)
    } finally {
        await seed.close()
        await persistence.idle()
    }

    const db = await createRuntime({ organizationId: platformId }, { persistence })
    try {
        const platformWrite = await db.execute({
            organizationId: platformId, storage: 'production', database: 'app', array: 'organizations',
            execute: 'object.create', object: { uuid: tenantId, _id: tenantId, roots: rootsConfig }
        })
        assert.equal(platformWrite.success, true, platformWrite.error?.join('; '))
        await waitForIdle(db)
        const tenantRead = await db.execute({
            organizationId: tenantId, storage: 'production', database: tenantId, array: 'products',
            execute: 'object.read', filter: { query: {} }
        })
        assert.equal(tenantRead.success, true, tenantRead.error?.join('; '))
        const organization = await db.organizations.get(tenantId)
        assert.deepEqual(organization.persistence.map(({ name, type, endpoint }) => ({ name, type, endpoint })), [
            { name: 'archive', type: 'persistence', endpoint: 's3://example' }
        ])
    } finally {
        await db.close()
        await persistence.idle()
    }
})
