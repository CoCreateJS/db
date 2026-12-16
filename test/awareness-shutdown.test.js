import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import DB from '../src/server/index.js'
import { initAwareness } from '../src/server/persistence/awareness.js'

test('Persistence idle observes awareness work spawned by final local persistence writes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-awareness-close-'))
    const errors = []
    const server = new EventEmitter()
    server.id = 'awareness-close-server'
    server.organizationId = 'awareness-close-org'
    const db = await DB.init(server, { prompt: false, config: { persistencePath: directory }, onError: error => errors.push(error) })
    try {
        const created = await db.execute({ organizationId: server.organizationId, storage: 'test', database: 'app',
            array: 'items', execute: 'object.create', object: { uuid: 'awareness-close-item' } })
        assert.equal(created.success, true, created.error?.join('; '))
        await db.trees.close()
        await db.persistence?.idle()
        assert.deepEqual(errors, [])
    } finally {
        await db.trees.close()
        await db.persistence?.idle()
        await rm(directory, { recursive: true, force: true })
    }
})


test('Awareness idle does not disable subsequent notifications', async () => {
    const errors = []
    let attempts = 0
    const awareness = initAwareness({ server: { id: 'test-server' },
        awarenessExecute: async () => { attempts++; throw new Error('test notification') },
        onError: error => errors.push(error) })
    const request = { operation: 'write', kind: 'leaf', organizationId: 'test-org', root: 'root', uuid: 'leaf' }
    awareness.notify({ ...request, roots: { storage: 'system', database: 'awareness' } })
    assert.equal(await awareness.idle(), false)
    assert.equal(attempts, 0)
    awareness.notify(request)
    assert.equal(await awareness.idle(), true)
    assert.equal(await awareness.idle(), false)
    awareness.notify(request)
    assert.equal(await awareness.idle(), true)
    assert.equal(attempts, 2)
    assert.equal(errors.length, 2)
    assert.equal(await awareness.idle(), false)
    assert.equal(awareness.close, undefined)
})

test('Awareness excludes its logical hierarchy and shared top-level reads', async () => {
    let attempts = 0
    const awareness = initAwareness({ server: { id: 'test-server' },
        awarenessExecute: async () => { attempts++; throw new Error('unexpected discovery') } })
    const request = { organizationId: 'test-org', kind: 'branch', root: 'root', uuid: 'branch' }
    awareness.notify({ ...request, operation: 'write', roots: { storage: 'system', database: 'awareness', array: 'leaf' } })
    awareness.notify({ ...request, operation: 'read', roots: { storage: 'system' } })
    awareness.notify({ ...request, operation: 'read', roots: {} })
    awareness.notify({ ...request, operation: 'write', kind: 'rootBranch', roots: { storage: 'app' } })
    assert.equal(await awareness.idle(), false)
    assert.equal(attempts, 0)
})
