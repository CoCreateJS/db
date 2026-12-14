import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import DB from '../src/server/index.js'

test('Independent persistence close drains awareness work spawned by final local persistence writes', async () => {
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
        await db.persistence?.close()
        assert.deepEqual(errors, [])
    } finally {
        await db.trees.close()
        await db.persistence?.close()
        await rm(directory, { recursive: true, force: true })
    }
})
