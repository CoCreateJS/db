import test from 'node:test'
import assert from 'node:assert/strict'
import { createRuntime } from '../test-support/runtime.mjs'
import { MemoryDisk } from '../test-support/memory-disk.mjs'

test('the configured server hostname resolves to the platform organization without an organization record', async () => {
    const organizationId = 'platform-server-host'
    const host = 'dev.example.test'
    const db = await createRuntime({ organizationId, host }, { persistence: new MemoryDisk() })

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
        await db.close()
        await db.persistence.idle()
    }
})
