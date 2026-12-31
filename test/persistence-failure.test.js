import test from 'node:test'
import assert from 'node:assert/strict'
import { open, mkdtemp, readFile, rm } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { init } from '../src/server/persistence/index.js'
import DB from '../src/server/index.js'
import { databaseRuntimes } from '../src/server/context.js'

const scope = { storage: 'test', database: 'app', array: 'items' }
const sprout = organizationId => `${organizationId}/test/app/items/sprout.json`
const leaf = (uuid, data, organizationId = 'org') => ({ operation: 'write', kind: 'leaf', organizationId,
    seed: sprout(organizationId), seeds: scope, uuid, data })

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
    const original = prototype.write, originalWritev = prototype.writev
    await probe.close()
    await rm(probePath, { force: true })
    prototype.write = function (buffer, offset, length, position) {
        const path = readlinkSync(`/proc/self/fd/${this.fd}`)
        return run({ original, path, buffer, offset, length, position, handle: this })
    }
    prototype.writev = function (buffers, position) {
        const path = readlinkSync(`/proc/self/fd/${this.fd}`)
        const buffer = Buffer.concat(buffers)
        const write = function (value, offset, length, position) {
            return originalWritev.call(this, [value.subarray(offset, offset + length)], position)
        }
        return run({ original: write, path, buffer, offset: 0, length: buffer.length, position, handle: this, buffers })
    }
    return () => { prototype.write = original; prototype.writev = originalWritev }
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

test('vectored appends complete partial writes inside every record section and at buffer boundaries', async t => {
    for (const partialIndex of [0, 1, 2, 3, 4]) {
        const directory = await mkdtemp(join(tmpdir(), 'cocreate-oplog-partial-write-'))
        t.after(() => rm(directory, { recursive: true, force: true }))
        let partial
        const restore = await withWriteInjection(({ original, path, buffer, offset, length, position, handle }) => {
            if (path.endsWith('/incoming') && partial !== undefined) {
                const bytes = partial
                partial = undefined
                return original.call(handle, buffer, offset, bytes, position)
            }
            return original.call(handle, buffer, offset, length, position)
        })
        try {
            const persistence = await init({ directory, workerId: 31, onError: error => { throw error } })
            const request = leaf(`partial-${partialIndex}`, Uint8Array.from([1, 2, 3, 4, 5, 6]))
            const metadata = { ...request }
            delete metadata.data
            const metadataLength = Buffer.byteLength(JSON.stringify(metadata))
            partial = [4, 9, 9 + Math.floor(metadataLength / 2), 9 + metadataLength, 9 + metadataLength + 2][partialIndex]
            assert.equal((await persistence.execute(request)).accepted, true)
            const log = await readFile(join(directory, 'org', 'test', 'app', 'items', 'log', '31', 'incoming'))
            const expectedHeader = Buffer.alloc(9)
            expectedHeader.writeUInt32LE(metadataLength, 1)
            expectedHeader.writeUInt32LE(request.data.length, 5)
            assert.deepEqual(log, Buffer.concat([expectedHeader, Buffer.from(JSON.stringify(metadata)), Buffer.from(request.data)]))
            assert.equal(await persistence.execute({ ...request, operation: 'read', bytes: true }).then(value => Buffer.from(value).equals(Buffer.from(request.data))), true)
            await persistence.idle()
        } finally { restore() }
    }
})

test('vectored appends reject zero-progress writes and archive only a complete record', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-oplog-zero-write-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const restore = await withWriteInjection(({ original, path, buffer, offset, length, position, handle }) => {
        if (path.endsWith('/incoming')) return Promise.resolve({ bytesWritten: 0, buffers: [] })
        return original.call(handle, buffer, offset, length, position)
    })
    try {
        const persistence = await init({ directory, workerId: 33, onError() {} })
        const request = leaf('zero-progress', 'payload')
        assert.deepEqual(await persistence.execute(request), { accepted: false, archived: true })
        assert.deepEqual(records(await readFile(join(directory, 'error.log'))).map(record => [record.request.uuid, record.data]), [['zero-progress', 'payload']])
        assert.equal(await persistence.execute({ ...request, operation: 'read' }), undefined)
    } finally { restore() }
})

test('partially failed vectored appends are rejected and archive the complete original record', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-oplog-partial-failure-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const restore = await withWriteInjection(({ original, path, buffer, offset, length, position, handle }) => {
        if (path.endsWith('/incoming')) {
            if (position === 0) return original.call(handle, buffer, offset, Math.min(5, length), position)
            throw new Error('injected writev failure after partial record')
        }
        return original.call(handle, buffer, offset, length, position)
    })
    try {
        const persistence = await init({ directory, workerId: 34, onError() {} })
        const data = Uint8Array.from([10, 20, 30, 40, 50, 60])
        const request = leaf('partial-failure', data)
        assert.deepEqual(await persistence.execute(request), { accepted: false, archived: true })
        data.fill(0xff)
        assert.deepEqual(records(await readFile(join(directory, 'error.log'))).map(record => [record.request.uuid, record.data]),
            [['partial-failure', Buffer.from([10, 20, 30, 40, 50, 60]).toString()]])
        assert.equal((await readFile(join(directory, 'org', 'test', 'app', 'items', 'log', '34', 'incoming'))).length, 0)
    } finally { restore() }
})

test('concurrent workers append complete records and a later archive repairs only a partial tail', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-error-log-workers-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    let partial = false, failIncoming = true
    const restore = await withWriteInjection(({ original, path, buffer, offset, length, position, handle }) => {
        if (path.endsWith('/incoming') && failIncoming) throw new Error('injected incoming failure')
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
        const initialBytes = await readFile(join(directory, 'error.log'))
        const initial = records(initialBytes)
        assert.deepEqual(new Set(initial.map(record => record.request.uuid)), new Set(['worker-one', 'worker-two']))

        const third = await init({ directory, workerId: 3, onError() {} })
        stores.push(third)
        partial = true
        const failed = await third.execute(leaf('partial-tail', 'payload-three'))
        assert.equal(failed.accepted, false)
        const beforeRepair = await readFile(join(directory, 'error.log'))
        assert.throws(() => records(beforeRepair), /complete oplog record/)
        assert.deepEqual(beforeRepair.subarray(0, initialBytes.length), initialBytes)

        failIncoming = false
        await third.execute(leaf('after-partial', 'payload-four'))
        const final = records(await readFile(join(directory, 'error.log')))
        assert.deepEqual(new Set(final.map(record => record.request.uuid)), new Set(['worker-one', 'worker-two', 'partial-tail']))
    } finally {
        restore()
        for (const persistence of stores) try { await persistence.idle() } catch {}
    }
})

test('worker termination during archive preserves prior records and makes the next attempt fail boundedly', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-error-log-worker-exit-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const restore = await withWriteInjection(({ original, path, buffer, offset, length, position, handle }) => {
        if (path.endsWith('/incoming')) throw new Error('injected incoming failure')
        return original.call(handle, buffer, offset, length, position)
    })
    try {
        const first = await init({ directory, workerId: 8, onError() {} })
        assert.equal((await first.execute(leaf('preserved-before-exit', 'payload-prior'))).archived, true)
    } finally { restore() }
    const originalArchive = await readFile(join(directory, 'error.log'))
    const moduleURL = new URL('../src/server/persistence/index.js', import.meta.url).href
    const source = `
        import { open } from 'node:fs/promises';
        import { readlinkSync } from 'node:fs';
        import { init } from ${JSON.stringify(moduleURL)};
        const probe = await open(process.env.OPLOG_DIR + '/probe', 'w+');
        const prototype = Object.getPrototypeOf(probe), writev = prototype.writev;
        await probe.close();
        prototype.writev = function (buffers, position) {
            const path = readlinkSync('/proc/self/fd/' + this.fd);
            if (path.endsWith('/incoming')) throw new Error('injected incoming failure');
            if (path.endsWith('/error.log')) {
                const buffer = Buffer.concat(buffers);
                return writev.call(this, [buffer.subarray(0, Math.max(1, Math.floor(buffer.length / 2)))], position)
                    .then(() => process.exit(0));
            }
            return writev.call(this, buffers, position);
        };
        const persistence = await init({ directory: process.env.OPLOG_DIR, workerId: 9, onError() {} });
        await persistence.execute({ ...${JSON.stringify(leaf('terminated-during-archive', 'payload-lost'))} });
        process.exit(2);
    `
    const child = spawn(process.execPath, ['--input-type=module', '-e', source], {
        env: { ...process.env, OPLOG_DIR: directory }, stdio: 'ignore'
    })
    const [code] = await once(child, 'exit')
    assert.equal(code, 0)
    const afterExit = await readFile(join(directory, 'error.log'))
    assert.deepEqual(afterExit.subarray(0, originalArchive.length), originalArchive)
    assert.throws(() => records(afterExit), /complete oplog record/)

    const nextWorker = await init({ directory, workerId: 10, onError() {} })
    const retry = await withWriteInjection(({ path }) => {
        if (path.endsWith('/incoming')) throw new Error('injected next-worker failure')
        throw new Error('unexpected file write')
    })
    try {
        const start = Date.now()
        const next = await nextWorker.execute(leaf('after-worker-exit', 'payload-next'))
        assert.equal(next.archived, false)
        assert.ok(Date.now() - start >= 400, 'stale lock wait is bounded')
    } finally { retry() }
    assert.deepEqual((await readFile(join(directory, 'error.log'))).subarray(0, originalArchive.length), originalArchive)
})

test('a failed archive is retried once after the next item succeeds and is reported if abandoned', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-error-log-retry-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    let failIncoming = true, failArchive = true, reports = []
    const restore = await withWriteInjection(({ original, path, buffer, offset, length, position, handle }) => {
        if (path.endsWith('/incoming') && failIncoming) throw new Error('injected incoming failure')
        if (path.endsWith('/error.log') && failArchive) throw new Error('injected archive failure')
        return original.call(handle, buffer, offset, length, position)
    })
    try {
        const persistence = await init({ directory, workerId: 5, onError: (error, request) => reports.push({ message: error.message, request }) })
        const first = await persistence.execute(leaf('retained', 'payload-retained'))
        assert.equal(first.accepted, false)
        assert.equal(first.archived, false)
        assert.equal(reports.length, 2, 'incoming and archive failures are reported')
        assert.equal(reports[1].request.uuid, 'retained')

        failIncoming = false
        const next = await persistence.execute(leaf('next-item', 'payload-next'))
        assert.equal(next.accepted, true)
        assert.equal(await persistence.execute({ ...leaf('next-item'), operation: 'read' }), 'payload-next')
        assert.equal(reports.length, 3, 'the failed final archive attempt is reported once')
        assert.equal(reports[2].request.uuid, 'retained')
        assert.match(reports[2].message, /Abandoning retained oplog record/)
        assert.deepEqual(records(await readFile(join(directory, 'error.log'))), [])
        await persistence.idle()
    } finally { restore() }
})

test('a successful read is the next item and triggers the single retained-record archive retry', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-error-log-read-retry-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    let failIncoming = true, failArchive = true
    const restore = await withWriteInjection(({ original, path, buffer, offset, length, position, handle }) => {
        if (path.endsWith('/incoming') && failIncoming) throw new Error('injected incoming failure')
        if (path.endsWith('/error.log') && failArchive) throw new Error('injected archive failure')
        return original.call(handle, buffer, offset, length, position)
    })
    try {
        const persistence = await init({ directory, workerId: 7, onError() {} })
        assert.equal((await persistence.execute(leaf('retained-by-read', 'payload'))).archived, false)
        failIncoming = false
        failArchive = false
        assert.equal(await persistence.execute({ ...leaf('retained-by-read'), operation: 'read' }), undefined)
        const archived = records(await readFile(join(directory, 'error.log')))
        assert.equal(archived.length, 1)
        assert.equal(archived[0].request.uuid, 'retained-by-read')
        assert.equal(archived[0].data, 'payload')
    } finally { restore() }
})

test('a second failed item escalates once and keeps outstanding records intact', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-error-log-escalate-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    let failIncoming = true, failArchive = true, failures = []
    const restore = await withWriteInjection(({ original, path, buffer, offset, length, position, handle }) => {
        if (path.endsWith('/incoming') && failIncoming) throw new Error('injected incoming failure')
        if (path.endsWith('/error.log') && failArchive) throw new Error('injected archive failure')
        return original.call(handle, buffer, offset, length, position)
    })
    try {
        const persistence = await init({ directory, workerId: 6, onFailure: (error, request) => failures.push({ error, request }), onError() {} })
        assert.equal((await persistence.execute(leaf('first-failure', 'payload-one'))).accepted, false)
        await assert.rejects(persistence.execute(leaf('second-failure', 'payload-two')), /injected incoming failure/)
        assert.equal(failures.length, 1)
        assert.equal(failures[0].request.uuid, 'second-failure')
        assert.equal(await persistence.execute({ ...leaf('first-failure'), operation: 'read' }).catch(() => undefined), undefined)
        assert.equal((await readFile(join(directory, 'error.log'))).length, 0)
    } finally { restore() }
})

test('runtime reporting exposes identifiers only and terminal failure disables harvesting and cordons the server', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-error-log-runtime-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const reports = [], escalations = []
    const server = {
        log: (...args) => reports.push(args),
        state: { execute: request => { escalations.push(request); return Promise.resolve() } }
    }
    const db = await DB.init(server, { prompt: false, config: { persistence: { path: directory } } })
    const runtime = databaseRuntimes.get(db)
    const restore = await withWriteInjection(({ path }) => {
        if (path.endsWith('/incoming')) throw new Error('injected failure without payload')
        throw new Error('injected archive failure')
    })
    try {
        const request = { ...leaf('leaf-id', 'PRIVATE DOCUMENT CONTENT', 'org-id'), token: 'PRIVATE TOKEN',
            object: { secret: 'PRIVATE OBJECT' } }
        assert.equal((await runtime.persistence.execute(request)).accepted, false)
        assert.deepEqual(reports[0], ['error', 'injected archive failure', {
            organizationId: 'org-id', seed: sprout('org-id'), kind: 'leaf', uuid: 'leaf-id', operation: 'write'
        }])
        assert.deepEqual(Object.keys(reports[1][2]).sort(), ['kind', 'operation', 'organizationId', 'seed', 'uuid'])
        const serializedReports = JSON.stringify(reports)
        assert.equal(serializedReports.includes('PRIVATE DOCUMENT CONTENT'), false)
        assert.equal(serializedReports.includes('PRIVATE TOKEN'), false)
        assert.equal(serializedReports.includes('PRIVATE OBJECT'), false)

        await assert.rejects(runtime.persistence.execute({ ...request, uuid: 'terminal-id' }))
        await Promise.resolve()
        assert.equal(runtime.config.harvest.enabled, false)
        assert.deepEqual(escalations, [{ execute: 'state.cordon', value: true }])
        assert.equal(reports.length, 4)
        assert.equal(JSON.stringify(reports).includes('PRIVATE DOCUMENT CONTENT'), false)
    } finally {
        restore()
        try { await runtime.trees.close() } catch {}
        try { await runtime.persistence.idle() } catch {}
    }
})

test('custom callbacks and console fallback receive only safe errors and allowlisted metadata', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-error-report-sinks-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const callbackReports = [], escalations = []
    const server = { state: { execute: request => { escalations.push(request); return Promise.resolve() } } }
    const db = await DB.init(server, { prompt: false, config: { persistence: { path: directory } },
        onError: (error, metadata) => { callbackReports.push({ error, metadata }); throw new Error('callback failure') } })
    const runtime = databaseRuntimes.get(db)
    let consoleReports = []
    const originalConsoleError = console.error
    const restore = await withWriteInjection(({ original, path, buffer, offset, length, position, handle }) => {
        if (path.endsWith('/incoming')) {
            const error = { toString() { throw new Error('PRIVATE ERROR STRING') } }
            Object.defineProperty(error, 'message', { get() { throw new Error('PRIVATE ERROR MESSAGE') } })
            throw error
        }
        return original.call(handle, buffer, offset, length, position)
    })
    try {
        const request = { ...leaf('callback-resource', 'PRIVATE PAYLOAD'), token: 'PRIVATE TOKEN',
            object: { secret: 'PRIVATE OBJECT' } }
        assert.equal((await runtime.persistence.execute(request)).archived, true)
        assert.ok(callbackReports[0].error instanceof Error)
        assert.equal(callbackReports[0].error.message, 'Persistence operation failed')
        assert.deepEqual(callbackReports[0].metadata, {
            organizationId: 'org', seed: sprout('org'), kind: 'leaf', uuid: 'callback-resource', operation: 'write'
        })
        const callbackText = JSON.stringify(callbackReports)
        for (const privateValue of ['PRIVATE PAYLOAD', 'PRIVATE TOKEN', 'PRIVATE OBJECT'])
            assert.equal(callbackText.includes(privateValue), false)

        // Trigger terminal failure; a throwing diagnostic callback must not block cordoning.
        await assert.rejects(runtime.persistence.execute(leaf('terminal-callback', 'payload')))
        await Promise.resolve()
        assert.equal(runtime.config.harvest.enabled, false)
        assert.deepEqual(escalations, [{ execute: 'state.cordon', value: true }])

        const fallbackDb = await DB.init({}, { prompt: false, config: { persistence: { path: join(directory, 'fallback') } } })
        const fallbackRuntime = databaseRuntimes.get(fallbackDb)
        console.error = (...args) => consoleReports.push(args)
        assert.equal((await fallbackRuntime.persistence.execute({ ...leaf('console-resource', 'PRIVATE CONSOLE PAYLOAD'),
            token: 'PRIVATE CONSOLE TOKEN' })).archived, true)
        assert.equal(consoleReports[0][0], 'Persistence operation failed')
        assert.deepEqual(consoleReports[0][1], {
            organizationId: 'org', seed: sprout('org'), kind: 'leaf', uuid: 'console-resource', operation: 'write'
        })
        assert.equal(JSON.stringify(consoleReports).includes('PRIVATE CONSOLE'), false)
        try { await fallbackRuntime.trees.close() } catch {}
        try { await fallbackRuntime.persistence.idle() } catch {}
    } finally {
        console.error = originalConsoleError
        restore()
        try { await runtime.trees.close() } catch {}
        try { await runtime.persistence.idle() } catch {}
    }
})
