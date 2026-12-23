import test from 'node:test'
import assert from 'node:assert/strict'
import { createRuntime } from '../test-support/runtime.mjs'
import { MemoryDisk } from '../test-support/memory-disk.mjs'
import { waitForIndex } from './benchmarks/shared/wait-for-index.mjs'
import { resolveProxyDestinations } from '../../tcp/src/index.js'

const platformId = 'platform-normalization'
const platformHost = 'dev.platform-normalization.test'
const tenantId = 'tenant-normalization'
const tenantHost = 'tenant-normalization.test'
const platformScope = { storage: 'production', database: 'app' }

async function addOrganization(db, organizationId, fields = {}) {
    const platform = await db.organizations.get(platformId)
    const result = await db.execute({
        execute: 'db.object.create', organizationId: platformId,
        ...platformScope, array: 'organizations',
        object: { uuid: organizationId, seeds: platform.seeds, ...fields }
    })
    assert.equal(result.success, true, result.error?.join('; '))
    await waitForIndex(db)
}

function read(db, fields = {}) {
    return db.execute({
        execute: 'db.object.read', array: 'servers',
        filter: { query: {}, limit: 0 },
        ...fields
    })
}

test('normalizes omitted platform request scope before hostname resolution', async () => {
    const persistence = new MemoryDisk()
    const db = await createRuntime({ organizationId: platformId, host: platformHost }, {
        persistence,
        config: platformScope
    })

    try {
        await addOrganization(db, platformId, {
            host: [{ name: platformHost, storage: 'dev', database: 'app' }]
        })
        await addOrganization(db, tenantId, {
            host: [{ name: tenantHost, storage: 'tenant-store', database: 'tenant-db' }]
        })

        const serverRecord = await db.execute({
            execute: 'db.object.create', organizationId: platformId,
            storage: 'dev', database: 'app', array: 'servers',
            object: { uuid: platformId, primary: { status: 'running' }, state: { isProxy: false } }
        })
        assert.equal(serverRecord.success, true, serverRecord.error?.join('; '))
        await waitForIndex(db)

        const destinations = []
        for await (const destination of resolveProxyDestinations({ db }, [{
            execute: 'db.object.read', array: 'servers',
            filter: { query: { uuid: platformId, 'state.isProxy': false, 'primary.status': 'running' }, limit: 1 }
        }])) destinations.push(destination)
        assert.equal(destinations.length, 1)
        assert.equal(destinations[0].uuid, platformId)

        for (const [label, request] of [
            ['all scope fields omitted', {}],
            ['explicit platform organization', { organizationId: platformId }],
            ['explicit platform hostname', { host: platformHost }]
        ]) {
            const result = await read(db, request)
            assert.equal(result.success, true, `${label}: ${result.error?.join('; ')}`)
            assert.equal(result.organizationId, platformId, label)
            assert.equal(result.host, platformHost, label)
            assert.equal(result.storage, 'dev', label)
            assert.equal(result.database, 'app', label)
        }

        const tenantByHost = await read(db, { host: tenantHost })
        assert.equal(tenantByHost.success, true, tenantByHost.error?.join('; '))
        assert.equal(tenantByHost.organizationId, tenantId)
        assert.equal(tenantByHost.storage, 'tenant-store')
        assert.equal(tenantByHost.database, 'tenant-db')

        const tenantById = await read(db, { organizationId: tenantId })
        assert.equal(tenantById.success, false)
        assert.match(tenantById.error.join('; '), /Unable to resolve storage and database/)

        const explicitBoth = await read(db, {
            organizationId: platformId, host: platformHost,
            storage: 'explicit-store', database: 'explicit-db'
        })
        assert.equal(explicitBoth.success, true, explicitBoth.error?.join('; '))
        assert.equal(explicitBoth.storage, 'explicit-store')
        assert.equal(explicitBoth.database, 'explicit-db')

        const explicitStorage = await read(db, {
            organizationId: platformId, host: platformHost, storage: 'explicit-store'
        })
        assert.equal(explicitStorage.success, true, explicitStorage.error?.join('; '))
        assert.equal(explicitStorage.storage, 'explicit-store')
        assert.equal(explicitStorage.database, 'app')

        const explicitDatabase = await read(db, {
            organizationId: platformId, host: platformHost, database: 'explicit-db'
        })
        assert.equal(explicitDatabase.success, true, explicitDatabase.error?.join('; '))
        assert.equal(explicitDatabase.storage, 'dev')
        assert.equal(explicitDatabase.database, 'explicit-db')

        const mismatch = await read(db, { organizationId: tenantId, host: platformHost })
        assert.equal(mismatch.success, false)
        assert.match(mismatch.error.join('; '), /Organization not found for host/)

        const mismatchTenantHost = await read(db, { organizationId: platformId, host: tenantHost })
        assert.equal(mismatchTenantHost.success, false)
        assert.match(mismatchTenantHost.error.join('; '), /Organization not found for host/)

        const databaseRead = await db.execute({
            execute: 'db.database.read', organizationId: platformId, host: platformHost
        })
        assert.equal(databaseRead.success, true, databaseRead.error?.join('; '))
        assert.equal(databaseRead.storage, 'dev')
        assert.notEqual(typeof databaseRead.database, 'string')
    } finally {
        await db.trees.close()
        await persistence.idle()
    }
})

test('a platform hostname without a stored mapping keeps platform scope fallback', async () => {
    const persistence = new MemoryDisk()
    const db = await createRuntime({ organizationId: platformId, host: platformHost }, {
        persistence,
        config: platformScope
    })
    try {
        const result = await read(db, {})
        assert.equal(result.success, true, result.error?.join('; '))
        assert.equal(result.organizationId, platformId)
        assert.equal(result.host, platformHost)
        assert.equal(result.storage, 'production')
        assert.equal(result.database, 'app')
    } finally {
        await db.trees.close()
        await persistence.idle()
    }
})

test('standalone DB without a server hostname keeps platform scope fallback', async () => {
    const persistence = new MemoryDisk()
    const db = await createRuntime({ organizationId: platformId }, {
        persistence,
        config: platformScope
    })
    try {
        const result = await read(db, {})
        assert.equal(result.success, true, result.error?.join('; '))
        assert.equal(result.organizationId, platformId)
        assert.equal(result.host, undefined)
        assert.equal(result.storage, 'production')
        assert.equal(result.database, 'app')
    } finally {
        await db.trees.close()
        await persistence.idle()
    }
})
