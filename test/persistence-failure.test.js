import test from 'node:test'
import assert from 'node:assert/strict'
import { open, mkdtemp, readFile, rm } from 'node:fs/promises'
import { readlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { init } from '../src/server/persistence/index.js'

const leaf = (uuid, data) => ({ operation: 'write', kind: 'leaf', organizationId: 'org', seed: 'tree', uuid, data })

function records(bytes) {
    const result = []
    for (let offset = 0; offset < bytes.length;) {
        assert.ok(offset + 9 <= bytes.length, 'complete oplog header')
        const metadataLength = bytes.readUInt32LE(offset + 1)
        const dataLength = bytes.readUInt32LE(offset + 5)
        const end = offset + 9 + metadataLength + dataLength
        assert.ok(end <= bytes.length, 'complete oplog record')
        result.push({
            request: JSON.parse(bytes.subarray(offset + 9, offset + 9 + metadataLength).toString()),
            data: bytes.subarray(offset + 9 + metadataLength, end).toString()
        })
        offset = end
    }
    return result
}

async function withWriteInjection(run) {
    const probePath = join(tmpdir(), `cocreate-failure-probe-${process.pid}`)
    const probe = await open(probePath, 'w+')
    const prototype = Object.getPrototypeOf(probe)
    const original = prototype.write
    await probe.close()
    await rm(probePath, { force: true })
    prototype.write = function (buffer, offset, length, position) {
        const path = readlinkSync(`/proc/self/fd/${this.fd}`)
        return run({ original, path, buffer, offset, length, position, handle: this })
    }
    return () => { prototype.write = original }
}

test('failed incoming records archive as complete binary records in one global error.log', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-error-log-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    let errors = 0
    const restore = await withWriteInjection(({ original, path, buffer, offset, length, position, handle }) => {
        if (path.endsWith('/incoming')) throw new Error('injected incoming failure')
        return original.call(handle, buffer, offset, length, position)
    })
    try {
        const persistence = await init({ directory, workerId: 1, onError: () => errors++ })
        const request = leaf('failed-leaf', 'original-payload')
        const result = await persistence.execute(request)
        assert.equal(result.accepted, false)
        await persistence.idle()
        assert.equal(errors, 1)
        const archived = records(await readFile(join(directory, 'error.log')))
        assert.equal(archived.length, 1)
        assert.equal(archived[0].request.uuid, 'failed-leaf')
        assert.equal(archived[0].data, 'original-payload')
        assert.equal(await persistence.execute({ ...request, operation: 'read' }), undefined)
        assert.equal(await readFile(join(directory, 'error.log')).then(bytes => bytes.length), archived[0].data.length + Buffer.byteLength(JSON.stringify(archived[0].request)) + 9)
    } finally { restore() }
})

test('concurrent workers append complete records and a later archive repairs only a partial tail', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-error-log-workers-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    let partial = false
    const restore = await withWriteInjection(({ original, path, buffer, offset, length, position, handle }) => {
        if (path.endsWith('/incoming')) throw new Error('injected incoming failure')
        if (path.endsWith('/error.log') && partial) {
            partial = false
            return original.call(handle, buffer, offset, Math.max(1, Math.floor(length / 2)), position).then(() => {
                throw new Error('injected partial archive failure')
            })
        }
        return original.call(handle, buffer, offset, length, position)
    })
    const stores = []
    try {
        const first = await init({ directory, workerId: 1, onError() {} })
        const second = await init({ directory, workerId: 2, onError() {} })
        stores.push(first, second)
        const [a, b] = await Promise.all([
            first.execute(leaf('worker-one', 'payload-one')),
            second.execute(leaf('worker-two', 'payload-two'))
        ])
        assert.equal(a.accepted, false)
        assert.equal(b.accepted, false)
        const initial = records(await readFile(join(directory, 'error.log')))
        assert.deepEqual(new Set(initial.map(record => record.request.uuid)), new Set(['worker-one', 'worker-two']))

        const third = await init({ directory, workerId: 3, onError() {} })
        stores.push(third)
        partial = true
        await assert.rejects(third.execute(leaf('partial-tail', 'payload-three')))
        const beforeRepair = await readFile(join(directory, 'error.log'))
        assert.throws(() => records(beforeRepair), /complete oplog record/)

        const fourth = await init({ directory, workerId: 4, onError() {} })
        stores.push(fourth)
        await fourth.execute(leaf('after-partial', 'payload-four'))
        const final = records(await readFile(join(directory, 'error.log')))
        assert.deepEqual(new Set(final.map(record => record.request.uuid)), new Set(['worker-one', 'worker-two', 'after-partial']))
    } finally {
        restore()
        for (const persistence of stores) try { await persistence.idle() } catch {}
    }
})
