import test from 'node:test'
import assert from 'node:assert/strict'
import { createRuntime } from '../test-support/runtime.mjs'
import { MemoryDisk } from '../test-support/memory-disk.mjs'
import { waitForIndex } from './benchmarks/shared/wait-for-index.mjs'

const seeds = () => ({
    storage: {}, database: { parent: 'storage' }, array: { parent: 'database' },
    object: { parent: 'array' }, index: { parent: 'array' }
})

test('DB resolves tenant seeds from the platform organization using payload organizationId', async () => {
    const persistence = new MemoryDisk()
    const platformId = 'platform'
    const tenantId = 'tenant-1'
    const db = await createRuntime({ organizationId: platformId }, { persistence })
    try {
        const platform = await db.organizations.get(platformId)
        assert.ok(platform.seeds.storage)
        assert.equal(platform.seeds.storage.parent, undefined)
        assert.equal('persistence' in platform, false)
        assert.equal('config' in platform, false)
        assert.equal('memory' in platform, false)
        assert.equal('path' in platform, false)
        assert.equal('persistenceResource' in platform, false)
        assert.equal(typeof platform.db.execute, 'function')
        assert.equal(typeof platform.db.seeds.get, 'function')

        const platformWrite = await db.execute({
            organizationId: platformId, storage: 'production', database: 'app', array: 'organizations',
            execute: 'object.create', object: { uuid: tenantId, _id: 'tenant-record', name: 'Tenant',
                host: [{ name: 'tenant.example.com', storage: 'development', database: 'site' }], seeds: seeds() }
        })
        assert.equal(platformWrite.success, true, platformWrite.error?.join('; '))
        await waitForIndex(db)

        const created = await db.execute({
            organizationId: tenantId, storage: 'production', database: 'app', array: 'products',
            execute: 'object.create', object: { value: 'resolved' }
        })
        assert.equal(created.success, true, created.error?.join('; '))
        const organization = await db.organizations.get(tenantId)
        const byHost = await db.organizations.get({ host: 'tenant.example.com' })
        assert.notEqual(byHost, organization)
        assert.equal(byHost.uuid, organization.uuid)
        assert.equal(organization.uuid, tenantId)
        assert.equal(organization.seeds.storage.parent, undefined)
        assert.equal(organization.seeds.object.parent, 'array')
        assert.equal('config' in organization, false)
        await waitForIndex(db)
        const platformRecord = await db.execute({
            organizationId: platformId, storage: 'production', database: 'app', array: 'organizations',
            execute: 'object.read', filter: { query: { uuid: tenantId }, limit: 1 }
        })
        assert.equal(platformRecord.object[0]?.seeds?.object?.parent, 'array',
            'named seed definitions are saved to the platform organization record')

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
        await db.trees.close()
        await persistence.idle()
    }
})

test('organization resolution returns fresh documents without discovering persistence APIs', async () => {
    const persistence = new MemoryDisk()
    const platformId = 'platform-persistence'
    const tenantId = 'tenant-persistence'
    const db = await createRuntime({ organizationId: platformId }, { persistence })
    try {
        const created = await db.execute({
            organizationId: platformId, storage: 'production', database: 'app', array: 'organizations',
            execute: 'object.create', object: { uuid: tenantId, seeds: seeds(),
                storage: 'org-storage-workflow', persistence: [{ name: 'legacy-destination' }] }
        })
        assert.equal(created.success, true, created.error?.join('; '))
        await waitForIndex(db)
        const first = await db.organizations.get(tenantId)
        const second = await db.organizations.get(tenantId)
        assert.notEqual(first, second)
        assert.equal(first.uuid, tenantId)
        assert.equal(first.storage, 'org-storage-workflow')
        assert.equal('persistence' in first, false)
        await db.trees.close(tenantId)
        const recreated = await db.organizations.get(tenantId)
        assert.equal(recreated.storage, 'org-storage-workflow')
        assert.equal('persistence' in recreated, false)
        const stored = await db.execute({
            organizationId: platformId, storage: 'production', database: 'app', array: 'organizations',
            execute: 'object.read', object: { uuid: tenantId }
        })
        assert.equal(stored.object[0].storage, 'org-storage-workflow')
        assert.deepEqual(stored.object[0].persistence, [{ name: 'legacy-destination' }],
            'legacy fields remain in stored records and need explicit migration')
        assert.equal(persistence.events.some(event => event.includes('apis')), false)
    } finally { await db.trees.close(); await persistence.idle() }
})
