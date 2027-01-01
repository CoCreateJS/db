import { mkdir, open, rename, writeFile, stat, readFile, readdir, unlink, rm, rmdir, opendir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import cluster from 'node:cluster'

function validateByteRangeRequest(request) {
    if (request.position === undefined && request.length === undefined) return undefined
    if (request.kind !== 'binary' || request.bytes !== true || request.operation !== 'read')
        throw new TypeError('Persistence byte ranges require a raw binary read')
    const position = request.position === undefined ? 0 : request.position
    const length = request.length
    if (!Number.isSafeInteger(position) || position < 0 ||
        (length !== undefined && (!Number.isSafeInteger(length) || length < 0)))
        throw new TypeError('Persistence byte range requires non-negative safe integer position and length')
    return position
}

function readRange(request, size) {
    const position = validateByteRangeRequest(request)
    if (position === undefined) return undefined
    const length = request.length
    const start = BigInt(position), available = size - start
    if (available <= 0n) return { position: start, length: 0 }
    const count = length === undefined ? available : (BigInt(length) < available ? BigInt(length) : available)
    if (count > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('Persistence byte range exceeds safe allocation size')
    return { position: start, length: Number(count) }
}

function createStorage(access, {
    resolvePath = persistencePath, errorLogPath, workerId = cluster.worker?.id ?? 0,
    onError = console.error, onFailure = onError, cleanupBinary
} = {}) {
    const materializationBatchSize = 128
    const logs = new Map()
    const closingHandles = new Set()
    let clearing
    const scope = request => {
        const owner = resolvePath({ ...request, operation: 'list', kind: 'sprout' })
        return join(owner, 'log')
    }
    const empty = filename => ({ filename, array: [], length: 0 })
    function serial(state, fn, request) {
        state.pendingOperations++
        const task = state.operations.then(() => {
            if (state.failure) throw state.failure
            return fn()
        })
        state.operations = task.catch(error => {
            if (!state.failure) { state.failure = error; onFailure(error, request) }
        }).finally(() => { state.pendingOperations-- })
        return task
    }
    async function logHandle(log) {
        if (log.handle) return log.handle
        try { return log.handle = await open(log.filename, 'r+') }
        catch (error) {
            if (error.code !== 'ENOENT') throw error
            return log.handle = await open(log.filename, 'w+')
        }
    }
    async function range(log, start, length) {
        const file = await logHandle(log), data = Buffer.alloc(length)
        for (let offset = 0; offset < length;) {
            const { bytesRead } = await file.read(data, offset, length - offset, start + offset)
            if (!bytesRead) throw new Error('Incomplete oplog record')
            offset += bytesRead
        }
        return data
    }
    async function put(log, data, position) {
        const file = await logHandle(log)
        for (let offset = 0; offset < data.length;) {
            const { bytesWritten } = await file.write(data, offset, data.length - offset, position + offset)
            if (!bytesWritten) throw new Error('Incomplete oplog write')
            offset += bytesWritten
        }
    }
    async function putv(file, buffers, position, incompleteMessage = 'Incomplete oplog write') {
        buffers = buffers.filter(buffer => buffer.length)
        let index = 0, offset = 0
        while (index < buffers.length) {
            const remaining = offset
                ? [buffers[index].subarray(offset), ...buffers.slice(index + 1, index + 16)]
                : buffers.slice(index, index + 16)
            const { bytesWritten } = await file.writev(remaining, position)
            if (!bytesWritten) throw new Error(incompleteMessage)
            if (position !== null) position += bytesWritten
            let consumed = bytesWritten
            while (index < buffers.length) {
                const available = buffers[index].length - offset
                if (consumed < available) {
                    offset += consumed
                    break
                }
                consumed -= available
                index++
                offset = 0
                if (!consumed) break
            }
        }
    }
    // Header: invalidation byte, metadata length, payload length (uint32 LE).
    async function load(log, latest) {
        const file = await logHandle(log)
        const { size } = await file.stat()
        while (log.length < size) {
            const start = log.length
            const header = await range(log, start, 9)
            const metaLength = header.readUInt32LE(1), dataLength = header.readUInt32LE(5)
            const length = 9 + metaLength + dataLength
            if (start + length > size) throw new Error('Incomplete oplog tail')
            const request = JSON.parse((await range(log, start + 9, metaLength)).toString())
            delete request.persistenceGeneration
            delete request.revision
            request.recovered = true
            const record = { request, path: resolvePath(request), log, start, length,
                dataStart: start + 9 + metaLength, dataLength, invalidated: !!header[0] }
            log.array.push(record)
            log.length += length
            if (!record.invalidated) {
                const previous = latest.get(record.path)
                if (previous) await invalidate(previous)
                latest.set(record.path, record)
            }
        }
    }
    async function getLog(directory) {
        let state = logs.get(directory)
        if (state) return state
        state = (async () => {
            const workerDirectory = join(directory, String(workerId))
            await mkdir(workerDirectory, { recursive: true })
            const value = { directory, incoming: empty(join(workerDirectory, 'incoming')),
                processing: empty(join(workerDirectory, 'process')),
                stage: empty(join(workerDirectory, 'stage')),
                latest: new Map(), operations: Promise.resolve(), pendingOperations: 0, failure: undefined, running: undefined }
            await load(value.processing, value.latest)
            await load(value.stage, value.latest)
            await load(value.incoming, value.latest)
            logs.set(directory, value)
            return value
        })()
        logs.set(directory, state)
        try { return await state }
        catch (error) { if (logs.get(directory) === state) logs.delete(directory); throw error }
    }
    function release(state) {
        if (!state.failure && !state.appendFailed && !state.running && !state.pendingOperations && !state.incoming.length && !state.stage.length && !state.processing.length && !state.latest.size &&
            logs.get(state.directory) === state) {
            logs.delete(state.directory)
            for (const log of [state.incoming, state.stage, state.processing]) if (log.handle) {
                const handle = log.handle
                log.handle = undefined
                const closing = handle.close().catch(onError).finally(() => closingHandles.delete(closing))
                closingHandles.add(closing)
            }
        }
    }
    async function invalidate(record) {
        if (!record || record.invalidated) return
        await put(record.log, Buffer.from([1]), record.start)
        record.invalidated = true
    }
    const readData = record => range(record.log, record.dataStart, record.dataLength)
    async function readRecord(record, request) {
        if (request.position === undefined && request.length === undefined) return readData(record)
        const selected = readRange(request, BigInt(record.dataLength))
        if (!selected.length) return Buffer.alloc(0)
        return range(record.log, record.dataStart + Number(selected.position), selected.length)
    }
    async function cleanupBinaries(request) {
        if (request.binaryDeletes === undefined) return
        if (request.kind !== 'leaf' || !Array.isArray(request.binaryDeletes) ||
            request.binaryDeletes.some(uuid => typeof uuid !== 'string' || !uuid))
            throw new TypeError('Leaf binary cleanup requires resource UUIDs')
        for (const uuid of new Set(request.binaryDeletes)) await cleanupBinary(request, uuid)
    }
    function encodeRecord(request, data) {
        const metadata = Buffer.from(JSON.stringify(request))
        const header = Buffer.alloc(9)
        header.writeUInt32LE(metadata.length, 1)
        header.writeUInt32LE(data.length, 5)
        return { buffers: [header, metadata, data], length: header.length + metadata.length + data.length,
            dataOffset: header.length + metadata.length }
    }
    async function archive(buffers) {
        const lockPath = errorLogPath + '.lock'
        let locked = false
        for (let attempt = 0; attempt < 100; attempt++) {
            try { await mkdir(lockPath); locked = true; break }
            catch (error) {
                if (error.code !== 'EEXIST') throw error
                await new Promise(resolve => setTimeout(resolve, 5))
            }
        }
        if (!locked) throw new Error('Timed out acquiring global error.log lock')
        let file
        try {
            file = await open(errorLogPath, 'a+')
            const { size } = await file.stat()
            const header = Buffer.alloc(9)
            let end = 0
            while (end + header.length <= size) {
                const { bytesRead } = await file.read(header, 0, header.length, end)
                if (bytesRead !== header.length) break
                const length = header.length + header.readUInt32LE(1) + header.readUInt32LE(5)
                if (!Number.isSafeInteger(length) || end + length > size) break
                end += length
            }
            if (end < size) await file.truncate(end)
            await putv(file, buffers, null, 'Incomplete oplog error archive write')
        } finally {
            try { await file?.close() }
            finally { await rmdir(lockPath) }
        }
    }
    async function appendBytes(state, request, bytes) {
        let log = state.incoming
        try {
            if (!state.appendFailed) {
                for (let attempt = 0; attempt < 2; attempt++) {
                    try { await putv(await logHandle(log), bytes, log.length); return log }
                    catch {}
                }
                await (await logHandle(log)).truncate(log.length)
                if (log.length && !state.stage.length) {
                    const filename = log.filename
                    const destination = state.stage.filename
                    if (state.stage.handle) {
                        await state.stage.handle.close()
                        state.stage.handle = undefined
                    }
                    await rename(filename, destination)
                    state.stage = log
                    log.filename = destination
                    state.incoming = log = empty(filename)
                }
            }
            try { await putv(await logHandle(log), bytes, log.length); return log }
            catch (error) {
                await (await logHandle(log)).truncate(log.length)
                const archiveBytes = state.failedRecord
                    ? [...state.failedRecord.buffers, ...bytes] : bytes
                try {
                    await archive(archiveBytes)
                    state.failedRecord = undefined
                }
                catch (archiveError) {
                    state.failedRecord = { buffers: archiveBytes.map(buffer => Buffer.from(buffer)), request }
                    onError(archiveError, request)
                }
                if (state.appendFailed) throw error
                state.appendFailed = true
                onError(error, request)
                schedule(state)
                return undefined
            }
        } catch (error) {
            state.failedRecord ??= { buffers: bytes.map(buffer => Buffer.from(buffer)), request }
            throw error
        }
    }
    async function retryFailedRecord(state) {
        if (!state.failedRecord) return
        const failed = state.failedRecord
        state.failedRecord = undefined
        state.appendFailed = false
        try { await archive(failed.buffers) }
        catch (error) {
            onError(new Error(`Abandoning retained oplog record after archive retry failed: ${error.message}`, { cause: error }), failed.request)
        }
    }
    async function append(state, request, path, data) {
        const previous = state.latest.get(path)
        if (previous?.request.binaryDeletes?.length) request = { ...request,
            binaryDeletes: [...new Set([...(request.binaryDeletes ?? []), ...previous.request.binaryDeletes])] }
        const encoded = encodeRecord(request, data)
        const log = await appendBytes(state, request, encoded.buffers)
        if (!log) return { accepted: false, archived: !state.failedRecord }
        state.appendFailed = false
        const record = { request, path, log, start: log.length, length: encoded.length,
            dataStart: log.length + encoded.dataOffset, dataLength: data.length, invalidated: false }
        log.array.push(record)
        log.length += record.length
        state.latest.set(path, record)
        await invalidate(previous)
        schedule(state)
        if (state.failedRecord) await retryFailedRecord(state)
        return { accepted: true, superseded: !!previous }
    }
    async function rotate(state) {
        if (state.processing.length) return true
        const source = state.stage.length ? 'stage' : 'incoming'
        if (!state[source].length) return false
        const filename = state[source].filename
        const destination = state.processing.filename
        if (state.processing.handle) {
            await state.processing.handle.close()
            state.processing.handle = undefined
        }
        await rename(filename, destination)
        state.processing = state[source]
        state.processing.filename = destination
        state[source] = empty(filename)
        await writeFile(filename, '')
        return true
    }
    async function drain(state) {
        while (await serial(state, () => rotate(state))) {
            const log = state.processing
            while (log.array.length) {
                const count = Math.min(materializationBatchSize, log.array.length)
                const processed = []
                while (processed.length < count) {
                    const record = log.array.at(-1 - processed.length)
                    const request = await serial(state, async () => {
                        if (record.invalidated) return
                        record.inFlight = true
                        return record.request.operation === 'write'
                            ? { ...record.request, data: await readData(record) }
                            : record.request
                    }, record.request)
                    // server.js publishes successful local writes to the existing bucket stage.
                    if (request) {
                        state.activeRequest = request
                        try { await access(request, record.path) }
                        catch (error) {
                            if (!state.failure) { state.failure = error; onFailure(error, request) }
                            throw error
                        }
                        finally { state.activeRequest = undefined }
                        if (request.binaryDeletes !== undefined) await serial(state, async () => {
                            if (record.invalidated || state.latest.get(record.path) !== record) return
                            await cleanupBinaries(request)
                        }, request)
                    }
                    processed.push(record)
                }
                await serial(state, async () => {
                    // Keep each bounded batch replayable until all of its accesses succeed.
                    const end = processed.at(-1).start
                    await (await logHandle(log)).truncate(end)
                    for (const record of processed)
                        if (state.latest.get(record.path) === record) state.latest.delete(record.path)
                    log.array.splice(log.array.length - processed.length, processed.length)
                    log.length = end
                }, processed.at(-1)?.request)
            }
            const handle = log.handle
            log.handle = undefined
            await handle?.close()
        }
    }
    function schedule(state) {
        if (state.running || state.failure) return
        state.running = drain(state).catch(error => {
            if (!state.failure) { state.failure = error; onFailure(error, state.activeRequest) }
        }).finally(() => {
            state.running = undefined
            if (!state.failure && (state.incoming.length || state.stage.length || state.processing.length)) schedule(state)
            if (!state.failure) release(state)
        })
    }
    async function idle() {
        for (;;) {
            const states = await Promise.all([...logs.values()])
            await Promise.all(states.map(state => state.operations))
            const failed = states.find(state => state.failure)
            const running = states.map(state => state.running).filter(Boolean)
            if (!running.length) {
                if (closingHandles.size) { await Promise.all([...closingHandles]); continue }
                const handles = []
                for (const state of states) for (const log of [state.incoming, state.stage, state.processing]) if (log.handle) {
                    const handle = log.handle
                    log.handle = undefined
                    handles.push(handle.close())
                }
                if (handles.length) { await Promise.all(handles); continue }
                if (failed) throw failed.failure
                return
            }
            await Promise.all(running)
        }
    }
    async function execute(request) {
        validateByteRangeRequest(request)
        const path = resolvePath(request)
        if (request.operation === 'clear') {
            if (clearing) await clearing
            clearing = (async () => {
                await idle()
                const result = await access(request, path)
                logs.clear()
                return result
            })()
            try { return await clearing } finally { clearing = undefined }
        }
        if (clearing) await clearing
        if (request.operation === 'list') return access(request, path)
        const state = await getLog(scope(request))
        if (request.operation === 'invalidate') return serial(state, async () => {
            const record = state.latest.get(path)
            await invalidate(record)
            if (state.latest.get(path) === record) state.latest.delete(path)
            const result = { invalidated: !!record, inFlight: !!record?.inFlight }
            if (state.failedRecord) await retryFailedRecord(state)
            return result
        }, request)
        if (request.operation === 'read' || request.operation === 'has') return serial(state, async () => {
            const record = state.latest.get(path)
            let result
            if (!record) {
                try { result = await access(request, path) }
                catch (error) {
                    if (!isMissingDiskError(error)) throw error
                    result = request.operation === 'has' ? false : undefined
                }
            } else if (request.operation === 'has') result = record.request.operation !== 'delete'
            else if (record.request.operation !== 'delete') {
                const data = await readRecord(record, request)
                result = request.bytes ? data : data.toString()
            }
            if (state.failedRecord) await retryFailedRecord(state)
            return result
        }, request).finally(() => release(state))
        if (request.operation !== 'write' && request.operation !== 'delete')
            throw new Error('Unsupported oplog operation: ' + request.operation)
        const { data: supplied, onlyIfMissing, localOnly, ...resource } = request
        const value = request.operation === 'write' ? supplied : ''
        if (value === undefined) throw new Error('Missing resource: ' + path)
        return serial(state, async () => {
            if (request.onlyIfMissing) {
                const current = state.latest.get(path)
                if (current) return current.request.operation === 'delete'
                    ? { cached: false, deleted: true }
                    : { cached: false, data: (await readData(current)).toString() }
                try {
                    const stored = await access({ ...request, operation: 'read' }, path)
                    if (stored !== undefined) return { cached: false, data: stored }
                } catch (error) { if (!isMissingDiskError(error)) throw error }
            }
            let data
            if (typeof value === 'string') data = Buffer.from(value)
            else if (ArrayBuffer.isView(value)) {
                const { buffer, byteOffset, byteLength } = value
                data = typeof SharedArrayBuffer !== 'undefined' && buffer instanceof SharedArrayBuffer
                    ? Buffer.from(value)
                    : Buffer.from(buffer, byteOffset, byteLength)
            } else if (value instanceof ArrayBuffer) data = Buffer.from(value)
            else if (value && ['sprouts', 'sprout', 'root', 'branch', 'leaf'].includes(resource.kind)) {
                data = Buffer.from(JSON.stringify(typeof value.getData === 'function' ? await value.getData() : value))
                if (typeof value.setBytes === 'function') value.setBytes(data.length)
                else value.bytes = data.length
            } else data = Buffer.from(await new Response(value).arrayBuffer())
            const result = await append(state, resource, path, data)
            return onlyIfMissing && result.accepted ? { cached: true } : result
        }, request)
    }
    async function deleted(request) {
        const state = await getLog(scope(request))
        const record = state.latest.get(resolvePath(request))
        return record?.request.operation === 'delete'
    }
    async function replay(filenames) {
        const latest = new Map(), logs = []
        try {
            // Log order is chronological: process, then stage, then incoming.
            for (const filename of filenames) {
                const log = empty(filename)
                try { log.handle = await open(filename, 'r+') }
                catch (error) { if (isMissingDiskError(error)) continue; throw error }
                logs.push(log)
                await load(log, latest)
            }
            // Match normal materialization: apply only the newest valid record
            // for each path, starting with the newest log and record.
            for (const log of [...logs].reverse()) for (const record of [...log.array].reverse()) {
                if (record.invalidated) continue
                const request = record.request
                if (request.operation !== 'write' && request.operation !== 'delete')
                    throw new Error('Unsupported recovery operation: ' + request.operation)
                if (request.operation === 'write') request.data = await readData(record)
                await access(request, record.path)
                await cleanupBinaries(request)
            }
            // Keep every log replayable until all surviving materializations
            // have succeeded. A failed latest record must remain recoverable.
            for (const log of logs) await log.handle.truncate(0)
        } finally {
            await Promise.all(logs.map(log => log.handle?.close()))
        }
    }
    async function recoverDirectory(directory) {
        try {
            // A worker must never replay another active worker's files.
            for await (const entry of await opendir(directory)) {
                if (!entry.isDirectory() || !/^\d+$/.test(entry.name) ||
                    (workerId !== 0 && entry.name !== String(workerId))) continue
                await replay(['process', 'stage', 'incoming'].map(name => join(directory, entry.name, name)))
            }
        } catch (error) { onFailure(error); throw error }
    }
    return { execute, idle, deleted, recoverDirectory }
}


const fileKinds = new Set(['file', 'binary', 'leaf', 'branch', 'root', 'sprout', 'sprouts'])
const operations = new Set(['read', 'write', 'delete', 'has', 'list', 'clear', 'invalidate'])

function validateShape({ operation, kind, uuid } = {}) {
    if (!operations.has(operation)) throw new Error(`Unsupported disk operation: ${operation}`)

    const directoryOperation = operation === 'list' || operation === 'clear'
    if (operation === 'list' && ['organization', 'sprout', 'branch', 'root', 'leaf'].includes(kind)) return { directoryOperation: false, kind }
    const expectedKind = directoryOperation ? 'directory' : 'file'
    if (directoryOperation ? kind !== expectedKind : !fileKinds.has(kind)) throw new Error(`Disk ${operation} requires kind "${expectedKind}"`)
    if (!directoryOperation && ['root', 'branch'].includes(kind) &&
        !(Number.isSafeInteger(uuid) && uuid >= 0) && !(typeof uuid === 'string' && uuid.length))
        throw new TypeError(`Disk ${kind} requires a non-negative integer id or UUID`)
    if (!directoryOperation && kind === 'leaf' && (typeof uuid !== 'string' || !uuid))
        throw new TypeError(`Disk ${kind} requires uuid`)
    if (!directoryOperation && kind === 'binary' && (typeof uuid !== 'string' || !uuid))
        throw new TypeError('Disk binary requires uuid')
    return { directoryOperation, kind }
}

/** Validate and resolve the canonical relative persistence path. */
export function persistencePath(request) {
    const { operation, kind, uuid, organizationId, seeds, key, path } = request
    const { directoryOperation } = validateShape(request)
    if (operation === 'clear') return undefined
    if (directoryOperation || kind === 'file') return relativePath(path, operation === 'list')
    if (operation === 'list' && kind === 'organization') return ''
    if (typeof organizationId !== 'string' || !organizationId)
        throw new TypeError('Disk organizationId must be a non-empty string')
    const organization = encodeComponent(organizationId, 'organizationId')
    if (kind === 'sprouts') return `${organization}/sprouts.json`

    const scopeNames = ['storage', 'database', 'array']
    let ended = false
    const names = []
    for (const key of scopeNames) {
        const name = seeds?.[key]
        if (name === undefined) { ended = true; continue }
        if (ended || typeof name !== 'string' || !name)
            throw new TypeError(`Disk ${kind} requires a contiguous named scope`)
        names.push(encodeComponent(name, 'Sprout scope'))
    }
    if (kind === 'binary' && names.length !== scopeNames.length)
        throw new TypeError('Disk binary requires storage, database, and array scope')
    if (kind === 'sprout') {
        const owner = [organization, ...names].join('/')
        if (operation === 'list') return owner
        if (!names.length) throw new TypeError('Disk Sprout requires a named scope')
        return `${owner}/sprout.json`
    }
    const owner = [organization, ...names].join('/')
    if (kind === 'binary') return `${owner}/binary/${assertComponent(encodeUuid(uuid), 'binary uuid')}`
    if (kind === 'leaf') {
        if (!names.length) throw new TypeError('Disk Leaf requires a named scope')
        if (operation === 'list') return `${owner}/leaves`
        const id = encodeUuid(uuid)
        assertComponent(`${id}.json`, 'leaf uuid')
        return `${owner}/leaves/${id}.json`
    }
    if (operation === 'list') {
        if (kind === 'root' || kind === 'branch') {
            if (typeof key !== 'string' || !key) throw new TypeError(`Disk ${kind} listing requires a field path`)
            return `${owner}/${kind === 'root' ? 'roots' : 'branches'}/${encodeFieldPath(key).join('/')}`
        }
    }
    if (kind === 'root' || kind === 'branch') {
        if (typeof key !== 'string' || !key) throw new TypeError(`Disk ${kind} requires a field path`)
        const field = encodeFieldPath(key).join('/')
        const id = typeof uuid === 'number' ? String(uuid) : `u${encodeUuid(uuid)}`
        assertComponent(`${id}.json`, `${kind} id`)
        return `${owner}/${kind === 'root' ? 'roots' : 'branches'}/${field}/${id}.json`
    }
    throw new Error(`Unsupported structural resource kind: ${kind}`)
}

const MAX_COMPONENT_LENGTH = 255
function assertComponent(value, label) {
    // Encoded components are ASCII, so JS length is their on-disk byte length.
    if (value.length > MAX_COMPONENT_LENGTH)
        throw new RangeError(`Disk ${label} exceeds ${MAX_COMPONENT_LENGTH} encoded bytes`)
    return value
}

function encodeComponent(value, label = 'path component') {
    return assertComponent(encodeValue(value, label), label)
}

function encodeFieldPath(value) {
    const encoded = encodeValue(value, 'field path')
    const components = []
    for (let offset = 0; offset < encoded.length; offset += MAX_COMPONENT_LENGTH)
        components.push(encoded.slice(offset, offset + MAX_COMPONENT_LENGTH))
    return components
}

function encodeValue(value, label) {
    if (typeof value !== 'string' || !value) throw new TypeError(`Disk ${label} must be a non-empty string`)
    try { return encodeURIComponent(value).replaceAll('.', '%2E') }
    catch { throw new TypeError(`Disk ${label} cannot be encoded as a path component`) }
}

const encodeUuid = value => typeof Buffer === 'function' ? Buffer.from(value).toString('hex') : Array.from(new TextEncoder().encode(value), byte => byte.toString(16).padStart(2, '0')).join('')

/** Validate the shared relative-path contract without allocating path segments. */
export function relativePath(value, allowEmpty = false) {
    if (allowEmpty && value === undefined) return ''
    if (typeof value !== 'string' || !value || /^[\\/]/.test(value) || /^[A-Za-z]:[\\/]/.test(value)) throw new Error('Disk path must be a non-empty relative path')
    if (value.includes('\\') || /(^|\/)\.{1,2}(?:\/|$)/.test(value)) throw new Error('Disk path must stay inside its configured directory')
    return value
}

/** Split a validated relative path for APIs that accept path components. */
export function pathSegments(value) { return relativePath(value).split('/').filter(Boolean) }

export const isMissingDiskError = error => error?.code === 'ENOENT' || error?.name === 'NotFoundError'


export async function initDisk(options, onMaterialized) {
    const root = resolve(options.directory ?? join(homedir(), '.cocreate', 'db'))
    await mkdir(root, { recursive: true })
    const directories = new Set([root])
    async function ensureDirectory(directory) {
        if (directories.has(directory)) return
        await mkdir(directory, { recursive: true })
        directories.add(directory)
    }
    let sequence = 0
    const resolvePath = request => {
        try {
            const key = persistencePath(request)
            if (key === undefined) return
            return join(['file', 'directory'].includes(request.kind) ? root : resolve(request.path ?? root), key)
        } catch (error) {
            try { (options.onError ?? console.error)(error, request) } catch {}
            throw error
        }
    }
    async function readPhysicalRange(path, request) {
        const file = await open(path, 'r')
        try {
            const { size } = await file.stat({ bigint: true })
            const selected = readRange(request, size)
            const data = Buffer.alloc(selected.length)
            let offset = 0
            while (offset < data.length) {
                const { bytesRead } = await file.read(data, offset, data.length - offset, selected.position + BigInt(offset))
                if (!bytesRead) return data.subarray(0, offset)
                offset += bytesRead
            }
            return data
        } finally { await file.close() }
    }
    async function* list(request) {
        const path = resolvePath({ ...request, operation: 'list' })
        try {
                for await (const entry of await opendir(path)) {
                    if (request.kind === 'sprout' || request.kind === 'organization') {
                        if (!entry.isDirectory() || entry.name === 'log') continue
                        try {
                            if (!(await stat(join(path, entry.name, request.kind === 'organization' ? 'sprouts.json' : 'sprout.json'))).isFile()) continue
                        } catch (error) { if (isMissingDiskError(error)) continue; throw error }
                        yield decodeURIComponent(entry.name)
                    } else if (entry.isFile() && entry.name.endsWith('.json')) {
                        const id = entry.name.slice(0, -5)
                        if (request.kind === 'leaf') {
                            if (!/^(?:[0-9a-f]{2})+$/.test(id)) continue
                            yield Buffer.from(id, 'hex').toString()
                        } else if (request.kind === 'root' || request.kind === 'branch') {
                            if (/^(?:0|[1-9]\d*)$/.test(id)) {
                                const structuralId = Number(id)
                                if (Number.isSafeInteger(structuralId)) yield structuralId
                            } else if (id.startsWith('u') && /^(?:[0-9a-f]{2})+$/.test(id.slice(1))) {
                                yield Buffer.from(id.slice(1), 'hex').toString()
                            }
                        } else yield decodeURIComponent(id)
                    }
                }

        } catch (error) { if (!isMissingDiskError(error)) throw error }
    }
    async function physical(request, path = resolvePath(request)) {
        switch (request.operation) {
            case 'read': return request.position !== undefined || request.length !== undefined
                ? await readPhysicalRange(path, request)
                : readFile(path, request.bytes ? undefined : 'utf8')
            case 'has': try { await stat(path); return true } catch (error) {
                if (isMissingDiskError(error)) return false
                throw error
            }
            case 'list': {
                if (request.kind === 'directory') {
                    try { return await readdir(path) }
                    catch (error) { if (isMissingDiskError(error)) return []; throw error }
                }
                if (request.limit !== undefined || request.cursor !== undefined) {
                    const limit = request.limit
                    const offset = request.cursor ?? 0
                    if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0)
                        throw new TypeError('Persistence list requires a positive limit and non-negative numeric cursor')
                    const items = []
                    let position = 0, more = false
                    for await (const uuid of list(request)) {
                        if (position++ < offset) continue
                        if (items.length === limit) { more = true; break }
                        items.push(uuid)
                    }
                    return { items, ...(more ? { nextCursor: offset + items.length } : {}) }
                }
                const uuids = []
                for await (const uuid of list(request)) uuids.push(uuid)
                return uuids
            }
            case 'clear':
                await rm(root, { recursive: true, force: true })
                await mkdir(root, { recursive: true })
                directories.clear(); directories.add(root)
                return true
            case 'delete': {
                await unlink(path).catch(error => { if (!isMissingDiskError(error)) throw error })
                return true
            }
            case 'write': {
                await ensureDirectory(dirname(path))
                const temporary = path + '.' + process.pid + '.' + sequence++ + '.tmp'
                try { await writeFile(temporary, request.data); await rename(temporary, path) }
                finally { await unlink(temporary).catch(error => { if (!isMissingDiskError(error)) throw error }) }
                return true
            }
        }
    }
    const disk = createStorage(async (request, path) => {
        const result = await physical(request, path)
        if (['write', 'delete'].includes(request.operation)) onMaterialized(request)
        return result
    }, { ...options, resolvePath, errorLogPath: join(root, 'error.log'),
        cleanupBinary: (request, uuid) => physical({ ...request, operation: 'delete', kind: 'binary', uuid }) })
    async function discover(directory, depth = 0) {
        if (depth > 4) return
        for await (const entry of await opendir(directory)) {
            if (!entry.isDirectory()) continue
            const child = join(directory, entry.name)
            if (entry.name === 'log') await disk.recoverDirectory(child)
            else if (!['leaf', 'branch', 'root'].includes(entry.name)) await discover(child, depth + 1)
        }
    }
    return { ...disk, resolvePath, physical, list, recover: () => discover(root) }
}
