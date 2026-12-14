import test from 'node:test'
import assert from 'node:assert/strict'
import { createRuntime } from '../test-support/runtime.mjs'
import { MemoryDisk } from '../test-support/memory-disk.mjs'

test('the configured server hostname resolves to the platform organization without an organization record', async () => {
    const organizationId = 'platform-server-host'
    const host = 'dev.example.test'
    const persistence = new MemoryDisk()
    const db = await createRuntime({ organizationId, host }, { persistence })

    try {
        const organization = await db.organizations.get({ host })
        assert.equal(organization.uuid, organizationId)
        assert.deepEqual(organization.host, [host])

        const read = await db.execute({
            execute: 'db.object.read',
            host,
            storage: 'production',
            database: 'app',
            array: 'servers',
            filter: { query: {}, limit: 1 }
        })
        assert.equal(read.success, true)

        await assert.rejects(
            db.organizations.get({ organizationId: 'other-organization', host }),
            /Organization not found for host/
        )
    } finally {
        await db.trees.close()
        await persistence.close()
    }
})

test('the configured server hostname applies stored platform host routing metadata', async () => {
    const organizationId = 'platform-server-host-mapping'
    const host = 'dev.example.test'
    const persistence = new MemoryDisk()
    const db = await createRuntime({ organizationId, host }, { persistence })

    try {
        const platform = await db.organizations.get(organizationId)
        const saved = await db.execute({
            execute: 'db.object.create',
            organizationId,
            storage: 'production',
            database: 'app',
            array: 'organizations',
            object: {
                uuid: organizationId,
                roots: platform.roots,
                host: [{ name: host, storage: 'dev', database: 'app' }]
            }
        })
        assert.equal(saved.success, true, saved.error?.join('; '))
        await persistence.close()

        const read = await db.execute({
            execute: 'db.object.read',
            organizationId,
            host,
            array: 'keys',
            filter: { query: {}, limit: 1 }
        })
        assert.equal(read.success, true, read.error?.join('; '))
        assert.equal(read.storage, 'dev')
        assert.equal(read.database, 'app')
    } finally {
        await db.trees.close()
        await persistence.close()
    }
})
