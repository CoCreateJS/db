import test from 'node:test'
import assert from 'node:assert/strict'
import { createPersistence } from '../src/server/persistence/bucket-stage.js'

const leaf = { kind: 'leaf', operation: 'write', organizationId: 'bucket-test', primary: 'tree', uuid: 'leaf' }
const target = (id, fetch) => ({ id, url: 'https://bucket.invalid/' + id, signing: false, fetch })

function stage(options) {
    const files = new Map()
    const disk = {
        queue: {},
        execute(request) {
            if (request.operation === 'read') return files.get(request.uuid)
            if (request.operation === 'write') {
                files.set(request.uuid, request.data)
                persistence.onDiskComplete(request)
            } else if (request.operation === 'delete') {
                files.delete(request.uuid)
                persistence.onDiskComplete(request)
            }
            return true
        }
    }
    const persistence = createPersistence(disk, { debounceMs: 0, ...options })
    return persistence
}

test('concurrent Bucket idle calls complete after a shared drain', { timeout: 3000 }, async () => {
    const writes = []
    const persistence = stage({ targets: [target('mock', async (_url, { body }) => {
        writes.push(body)
        return { ok: true }
    })] })
    await persistence.execute({ ...leaf, data: 'saved' })
    await Promise.all([persistence.idle(), persistence.idle(), persistence.idle()])
    assert.deepEqual(writes, ['saved'])
    assert.equal(persistence.bucketStatus.pending + persistence.bucketStatus.inFlight, 0)
})

test('a missing awareness peer falls through to Bucket and caches the result locally', async () => {
    const events = []
    const persistence = stage({ targets: [target('mock', async (_url, init) => {
        events.push(`bucket-${init.method.toLowerCase()}`)
        return new Response('bucket-value', { status: 200 })
    })] })
    const value = await persistence.execute({ ...leaf, operation: 'read', path: undefined,
        awarenessRead: async () => { events.push('awareness'); return undefined } })
    assert.equal(value, 'bucket-value')
    assert.deepEqual(events, ['awareness', 'bucket-get'])
    assert.equal(await persistence.execute({ ...leaf, operation: 'read', path: undefined }), 'bucket-value')
})

test('Bucket dispatch retries only the failed target and respects its retry deadline', { timeout: 3000 }, async () => {
    const calls = [], errors = []
    const persistence = stage({
        debounceMs: 10,
        retryMs: 25,
        onError: (_error, { target }) => errors.push(target),
        targets: [
            target('first', async () => { calls.push(['first', performance.now()]); return { ok: true } }),
            target('second', async () => {
                calls.push(['second', performance.now()])
                return calls.length === 2 ? { ok: false, status: 503, async text() { return 'retry' } } : { ok: true }
            })
        ]
    })
    await persistence.execute({ ...leaf, data: 'saved' })
    await persistence.idle()
    assert.deepEqual(calls.map(([id]) => id), ['first', 'second', 'second'])
    assert.deepEqual(errors, ['second'])
    assert.ok(calls[2][1] - calls[1][1] >= 20)
})

test('Bucket dispatch keeps successive generations for the same leaf in order', { timeout: 3000 }, async () => {
    const firstStarted = Promise.withResolvers(), firstFinished = Promise.withResolvers()
    const writes = []
    const persistence = stage({ concurrency: 2, targets: [target('mock', async (_url, { body }) => {
        writes.push(body)
        if (body === 'old') {
            firstStarted.resolve()
            await firstFinished.promise
        }
        return { ok: true }
    })] })
    await persistence.execute({ ...leaf, data: 'old' })
    await firstStarted.promise
    try {
        await persistence.execute({ ...leaf, data: 'new' })
    } finally {
        firstFinished.resolve()
    }
    await persistence.idle()
    assert.deepEqual(writes, ['old', 'new'])
})
