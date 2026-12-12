import test from 'node:test'
import assert from 'node:assert/strict'
import { createRuntime } from '../test-support/runtime.mjs'
import { createStorage } from '../src/server/persistence/core.js'
import { Leaves } from '../src/server/trees/tree/leaves.js'
import { waitForIndex } from './benchmarks/shared/wait-for-index.mjs'

const scope = { organizationId: 'handoff', storage: 'main', database: 'app', array: 'items' }

test('unavailable and rejecting optional consumers do not change memory CRUD or DB close', async () => {
    const report = console.error, errors = []
    console.error = error => errors.push(error)
    try {
        for (const asynchronous of [false, true]) {
            const failure = new Error('unavailable')
            const consumer = { queue: {}, execute(request) {
                if (request.operation !== 'write') return request.operation === 'has' ? false : undefined
                if (asynchronous) return Promise.reject(failure)
                throw failure
            } }
            const db = await createRuntime({}, { persistence: consumer })
            try {
                const send = payload => db.execute({ ...scope, ...payload })
                assert.equal((await send({ execute: 'db.object.create', object: { uuid: 'live', score: 1 } })).success, true)
                await waitForIndex(db)
                assert.equal((await send({ execute: 'db.object.read', object: { uuid: 'live' } })).object[0].score, 1)
                assert.equal((await send({ execute: 'db.object.update', object: { uuid: 'live', score: 2 } })).success, true)
                await waitForIndex(db)
                assert.equal((await send({ execute: 'db.object.read', filter: { query: { score: 2 } } })).object.length, 1)
                assert.equal((await send({ execute: 'db.object.delete', object: { uuid: 'live' } })).success, true)
                await waitForIndex(db)
                assert.equal((await send({ execute: 'db.object.read', object: { uuid: 'live' } })).object.length, 0)
            } finally { await db.close() }
        }
    } finally { console.error = report }
    assert.ok(errors.length > 0)
})

test('leaf hydration started before removal cannot restore a deleted leaf after cleanup', async () => {
    let start, release
    const started = new Promise(resolve => { start = resolve })
    const hold = new Promise(resolve => { release = resolve })
    let value = JSON.stringify({ object: { uuid: 'deleted', root: 'object' } }), first = true
    const adapter = createStorage(async request => {
        if (request.operation === 'delete') { value = undefined; return true }
        const snapshot = value
        if (first) { first = false; start(); await hold }
        return snapshot
    })
    const leaves = new Leaves({ persistence: request => adapter.execute({ ...request, primary: 'table', path: 'leaf.json' }) })
    leaves.belongs = () => true
    leaves.deleted = new Map()
    const read = leaves.get('deleted')
    await started
    leaves.deleted.set('deleted', {})
    leaves.delete('deleted')
    adapter.execute({ operation: 'delete', kind: 'leaf', primary: 'table', uuid: 'deleted', path: 'leaf.json' })
    await adapter.idle()
    leaves.deleted.clear()
    release()
    assert.equal(await read, undefined)
    assert.equal(leaves.size, 0)
})
