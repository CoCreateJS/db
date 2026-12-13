// Experimental replacement for the local persistence queue.
// Keep server.js filesystem access and bucket-stage.js target handling unchanged.
import { mkdir, open, rename, writeFile, truncate, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { persistencePath } from './core.js'
import cluster from 'node:cluster'

export function createStorage(access, {
    resolvePath = persistencePath, resolveResident,
    workerId = cluster.worker?.id ?? 0, onError = console.error
} = {}) {
    const queue = new Map(), logs = new Map(), errors = new Map()
    let operations = Promise.resolve()
    let failure
    function serial(fn) {
        const task = operations.then(() => {
            if (failure) throw failure
            return fn()
        })
        operations = task.catch(error => {
            failure ??= error
        })
        return task
    }
    const scope = request => request.kind === 'file' || request.kind === 'roots'
        ? join(dirname(resolvePath(request)), 'log')
        : join(dirname(resolvePath({ ...request, operation: 'read', kind: 'root', uuid: request.primary })), 'log')
    const empty = filename => ({ filename, array: [], length: 0 })
    async function range(filename, start, length) {
        const file = await open(filename, 'r')
        try {
            const data = Buffer.alloc(length)
            for (let offset = 0; offset < length;) {
                const { bytesRead } = await file.read(data, offset, length - offset, start + offset)
                if (!bytesRead) throw new Error('Incomplete oplog record')
                offset += bytesRead
            }
            return data
        } finally { await file.close() }
    }
    async function put(filename, data, position) {
        const file = await open(filename, 'r+')
        try {
            for (let offset = 0; offset < data.length;) {
                const { bytesWritten } = await file.write(data, offset, data.length - offset, position + offset)
                if (!bytesWritten) throw new Error('Incomplete oplog write')
                offset += bytesWritten
            }
        } finally { await file.close() }
    }
    // Header: invalidation byte, metadata length, payload length (uint32 LE).
    async function load(log) {
        const file = await open(log.filename, 'a')
        await file.close()
        const { size } = await stat(log.filename)
        while (log.length < size) {
            const start = log.length
            const header = await range(log.filename, start, 9)
            const metaLength = header.readUInt32LE(1), dataLength = header.readUInt32LE(5)
            const length = 9 + metaLength + dataLength
            if (start + length > size) throw new Error('Incomplete oplog tail')
            const request = JSON.parse((await range(log.filename, start + 9, metaLength)).toString())
            delete request.persistenceGeneration
            delete request.revision
            request.recovered = true
            const record = { request, path: resolvePath(request), log, start, length,
                dataStart: start + 9 + metaLength, dataLength, invalidated: !!header[0] }
            log.array.push(record)
            log.length += length
            if (!record.invalidated) {
                const previous = queue.get(record.path)
                if (previous) await invalidate(previous)
                queue.set(record.path, record)
            }
        }
    }
    async function getLog(directory) {
        let state = logs.get(directory)
        if (state) return state
        await mkdir(directory, { recursive: true })
        state = { incoming: empty(join(directory, workerId + '.log')),
            processing: empty(join(directory, workerId + '.process.log')) }
        await load(state.processing)
        await load(state.incoming)
        logs.set(directory, state)
        return state
    }
    async function invalidate(record) {
        if (!record || record.invalidated) return
        await put(record.log.filename, Buffer.from([1]), record.start)
        record.invalidated = true
    }
    const readData = record => range(record.log.filename, record.dataStart, record.dataLength)
    async function append(request, path, data) {
        const state = await getLog(scope(request))
        const log = state.incoming
        const previous = queue.get(path)
        const metadata = Buffer.from(JSON.stringify(request))
        const header = Buffer.alloc(9)
        header.writeUInt32LE(metadata.length, 1)
        header.writeUInt32LE(data.length, 5)
        const bytes = Buffer.concat([header, metadata, data])
        const record = { request, path, log, start: log.length, length: bytes.length,
            dataStart: log.length + 9 + metadata.length, dataLength: data.length, invalidated: false }
        await put(log.filename, bytes, record.start)
        log.array.push(record)
        log.length += record.length
        queue.set(path, record)
        await invalidate(previous)
        schedule(state)
        return { accepted: true, superseded: !!previous }
    }
    async function rotate(state) {
        if (state.processing.length) return true
        if (!state.incoming.length) return false
        const filename = state.incoming.filename
        const destination = state.processing.filename
        await rename(filename, destination)
        state.processing = state.incoming
        state.processing.filename = destination
        state.incoming = empty(filename)
        await writeFile(filename, '')
        return true
    }
    async function drain(state) {
        while (await serial(() => rotate(state))) {
            const log = state.processing
            while (log.array.length) {
                const record = log.array.at(-1)
                const request = await serial(async () => {
                    if (record.invalidated) return
                    record.inFlight = true
                    return record.request.operation === 'write'
                        ? { ...record.request, data: await readData(record) }
                        : record.request
                })
                // server.js publishes successful local writes to the existing bucket stage.
                if (request) await access(request, record.path)
                await serial(async () => {
                    await truncate(log.filename, record.start)
                    log.length = record.start
                    log.array.pop()
                    if (queue.get(record.path) === record) queue.delete(record.path)
                })
            }
        }
    }
    function schedule(state) {
        if (state.running || failure) return
        state.running = drain(state).catch(error => {
            failure ??= error
            errors.set(state.incoming.filename, error)
            onError(error)
        }).finally(() => {
            state.running = undefined
            if (!failure && (state.incoming.length || state.processing.length)) schedule(state)
        })
    }
    async function idle() {
        for (;;) {
            await operations
            if (failure) throw failure
            const running = [...logs.values()].map(state => state.running).filter(Boolean)
            if (!running.length) return
            await Promise.all(running)
        }
    }
    async function execute(request) {
        const path = resolvePath(request)
        if (request.operation === 'clear') {
            await idle()
            return serial(async () => {
                const result = await access(request, path)
                logs.clear()
                return result
            })
        }
        if (request.operation === 'harvest') {
            await operations
            if (failure) throw failure
            return
        }
        if (request.operation === 'list') return access(request, path)
        if (request.operation === 'cancel') return serial(async () => {
            const record = queue.get(path)
            await invalidate(record)
            queue.delete(path)
            return { cancelled: !!record, inFlight: !!record?.inFlight }
        })
        if (request.operation === 'read' || request.operation === 'has') return serial(async () => {
            const record = queue.get(path)
            if (!record) return access(request, path)
            if (request.operation === 'has') return record.request.operation !== 'delete'
            if (record.request.operation === 'delete') return undefined
            const data = await readData(record)
            return request.bytes ? data : data.toString()
        })
        if (request.operation !== 'write' && request.operation !== 'delete')
            throw new Error('Unsupported oplog operation: ' + request.operation)
        // Snapshot before yielding so eviction cannot discard the source.
        const { data: supplied, awarenessRead, ...resource } = request
        const value = request.operation === 'write' ? supplied ?? resolveResident?.(request) : ''
        if (value === undefined) throw new Error('Missing resource: ' + path)
        const data = typeof value === 'string' || ArrayBuffer.isView(value) || value instanceof ArrayBuffer
            ? Buffer.from(value) : Buffer.from(await new Response(value).arrayBuffer())
        return serial(() => append(resource, path, data))
    }
    return {
        execute, queue, errors, idle,
        pendingResource: request => queue.get(resolvePath(request))?.request,
        pendingCount(request) {
            const directory = scope(request)
            let count = 0
            for (const record of queue.values()) if (dirname(record.log.filename) === directory) count++
            return count
        },
        deleted: request => queue.get(resolvePath(request))?.request.operation === 'delete',
        recover: request => serial(async () => schedule(await getLog(scope(request)))),
        recoverDirectory: directory => serial(async () => schedule(await getLog(directory)))
    }
}
export default { createStorage }
