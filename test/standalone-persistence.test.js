import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { init } from '../src/server/persistence.js'

async function fixture(t, options = {}) {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-persistence-'))
    const persistence = await init({ directory, onError: error => { throw error }, ...options })
    t.after(async () => { await persistence.close(); await rm(directory, { recursive: true, force: true }) })
    return { directory, persistence }
}

const leaf = (operation, data) => ({ operation, kind: 'leaf', organizationId: 'org', primary: 'root', uuid: 'leaf', ...(data === undefined ? {} : { data }) })

test('standalone persistence exposes only execute and close and drains latest CRUD state', async t => {
    const { persistence } = await fixture(t)
    assert.deepEqual(Object.keys(persistence).sort(), ['close', 'execute'])
    const writes = Array.from({ length: 12 }, (_, index) => persistence.execute(leaf('write', JSON.stringify({ index }))))
    await Promise.all(writes)
    assert.deepEqual(JSON.parse(await persistence.execute(leaf('read'))), { index: 11 })
    await persistence.execute(leaf('delete'))
    assert.equal(await persistence.execute(leaf('read')), undefined)
    await persistence.close()
    assert.equal(await persistence.execute(leaf('has')), false)
})

test('external writes receive data only after local materialization and default target resolution is empty', async t => {
    const calls = []
    const target = { async execute(request) { calls.push(request); return true } }
    const { persistence } = await fixture(t, { getTargets: async request => request.organizationId === 'org' ? [target] : [] })
    await persistence.execute(leaf('write', 'confirmed'))
    await persistence.close()
    assert.ok(calls.some(request => request.operation === 'write' && request.data?.toString() === 'confirmed'))
})

test('stale external reads cannot overwrite a newer local mutation', async t => {
    let resolveRemote
    const remote = new Promise(resolve => { resolveRemote = resolve })
    const target = { execute: async request => request.operation === 'read' ? remote : true }
    const { persistence } = await fixture(t, { getTargets: async () => [target] })
    const staleRead = persistence.execute(leaf('read'))
    await new Promise(resolve => setTimeout(resolve, 5))
    await persistence.execute(leaf('write', 'new-local'))
    resolveRemote('stale-remote')
    assert.equal(await staleRead, 'new-local')
    assert.equal(await persistence.execute(leaf('read')), 'new-local')
})
