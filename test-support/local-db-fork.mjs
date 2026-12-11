import assert from 'node:assert/strict'
import DB from '../src/server/index.js'
import { databaseRuntimes } from '../src/server/context.js'
import { waitForIdle } from '../test/benchmarks/shared/wait-for-index.mjs'
import { MemoryDisk } from './memory-disk.mjs'

const value = process.argv[2]
const scope = { organizationId: 'shared-org', storage: 'main', database: 'app', array: 'items' }
const db = await DB.init({ isPrimary: false, isWorker: true,
    send() { throw Error('DB must execute without transport') }
}, { prompt: false, persistence: new MemoryDisk() })
const runtime = databaseRuntimes.get(db)
try {
    const created = await db.execute({ ...scope, execute: 'object.create', object: { uuid: 'same-id', value } })
    assert.equal(created.success, true)
    await waitForIdle(runtime)
    const read = await db.execute({ ...scope, execute: 'object.read', filter: { query: { value }, limit: 1 } })
    assert.equal(read.object[0].value, value)
    const updated = await db.execute({ ...scope, execute: 'object.update', object: { uuid: 'same-id', value: `${value}-updated` } })
    assert.equal(updated.success, true)
    await waitForIdle(runtime)
    const found = await db.execute({ ...scope, execute: 'object.read', filter: { query: { value: `${value}-updated` }, limit: 1 } })
    assert.equal(found.object[0].uuid, 'same-id')
    const deleted = await db.execute({ ...scope, execute: 'object.delete', object: { uuid: 'same-id' } })
    assert.equal(deleted.success, true)
    await waitForIdle(runtime)
    const missing = await db.execute({ ...scope, execute: 'object.read', object: { uuid: 'same-id' } })
    assert.equal(missing.object.length, 0)
    assert.equal(runtime.pendingIndexCount, 0)
    assert.equal(runtime.pendingPersistenceCount, 0)
    console.log(JSON.stringify({ pid: process.pid, value, status: 'passed' }))
} finally { await runtime.close() }
