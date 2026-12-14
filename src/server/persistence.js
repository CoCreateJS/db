import { createHash } from 'node:crypto'
import { mkdir, open, rename, writeFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import cluster from 'node:cluster'

function createStorage(access, {
    resolvePath = persistencePath, workerId = cluster.worker?.id ?? 0, onError = console.error
} = {}) {
    const materializationBatchSize = 128
    const logs = new Map()
    const closingHandles = new Set()
    let clearing
    const scope = request => request.kind === 'file' || request.kind === 'roots'
        ? join(dirname(resolvePath(request)), 'log')
        : join(dirname(resolvePath({ ...request, operation: 'read', kind: 'root', uuid: request.primary })), 'log')
    const empty = filename => ({ filename, array: [], length: 0 })
    function serial(state, fn) {
        state.pendingOperations++
        const task = state.operations.then(() => {
            if (state.failure) throw state.failure
            return fn()
        })
        state.operations = task.catch(error => { state.failure ??= error }).finally(() => { state.pendingOperations-- })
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
        if (state) return await state
        state = (async () => {
            await mkdir(directory, { recursive: true })
            const value = { directory, incoming: empty(join(directory, workerId + '.log')),
                processing: empty(join(directory, workerId + '.process.log')),
                latest: new Map(), operations: Promise.resolve(), pendingOperations: 0, failure: undefined, running: undefined }
            await load(value.processing, value.latest)
            await load(value.incoming, value.latest)
            logs.set(directory, value)
            return value
        })()
        logs.set(directory, state)
        try { return await state }
        catch (error) { if (logs.get(directory) === state) logs.delete(directory); throw error }
    }
    function release(state) {
        if (!state.running && !state.pendingOperations && !state.incoming.length && !state.processing.length && !state.latest.size &&
            logs.get(state.directory) === state) {
            logs.delete(state.directory)
            for (const log of [state.incoming, state.processing]) if (log.handle) {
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
    async function append(state, request, path, data) {
        const log = state.incoming
        const previous = state.latest.get(path)
        const metadata = Buffer.from(JSON.stringify(request))
        const header = Buffer.alloc(9)
        header.writeUInt32LE(metadata.length, 1)
        header.writeUInt32LE(data.length, 5)
        const bytes = Buffer.concat([header, metadata, data])
        const record = { request, path, log, start: log.length, length: bytes.length,
            dataStart: log.length + 9 + metadata.length, dataLength: data.length, invalidated: false }
        await put(log, bytes, record.start)
        log.array.push(record)
        log.length += record.length
        state.latest.set(path, record)
        await invalidate(previous)
        schedule(state)
        return { accepted: true, superseded: !!previous }
    }
    async function rotate(state) {
        if (state.processing.length) return true
        if (!state.incoming.length) return false
        const filename = state.incoming.filename
        const destination = state.processing.filename
        if (state.processing.handle) {
            await state.processing.handle.close()
            state.processing.handle = undefined
        }
        await rename(filename, destination)
        state.processing = state.incoming
        state.processing.filename = destination
        state.incoming = empty(filename)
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
                    })
                    // server.js publishes successful local writes to the existing bucket stage.
                    if (request) await access(request, record.path)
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
                })
            }
            const handle = log.handle
            log.handle = undefined
            await handle?.close()
        }
    }
    function schedule(state) {
        if (state.running || state.failure) return
        state.running = drain(state).catch(error => {
            state.failure ??= error
            onError(error)
        }).finally(() => {
            state.running = undefined
            if (!state.failure && (state.incoming.length || state.processing.length)) schedule(state)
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
                for (const state of states) for (const log of [state.incoming, state.processing]) if (log.handle) {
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
        if (request.operation === 'invalidate') return await serial(state, async () => {
            const record = state.latest.get(path)
            await invalidate(record)
            if (state.latest.get(path) === record) state.latest.delete(path)
            return { invalidated: !!record, inFlight: !!record?.inFlight }
        })
        if (request.operation === 'read' || request.operation === 'has') return await serial(state, async () => {
            const record = state.latest.get(path)
            if (!record) {
                try { return await access(request, path) }
                catch (error) {
                    if (!isMissingDiskError(error)) throw error
                    return request.operation === 'has' ? false : undefined
                }
            }
            if (request.operation === 'has') return record.request.operation !== 'delete'
            if (record.request.operation === 'delete') return undefined
            const data = await readData(record)
            return request.bytes ? data : data.toString()
        }).finally(() => release(state))
        if (request.operation !== 'write' && request.operation !== 'delete')
            throw new Error('Unsupported oplog operation: ' + request.operation)
        // Snapshot before yielding so eviction cannot discard the source.
        const { data: supplied, bucketCache, onlyIfMissing, localOnly, ...resource } = request
        const value = request.operation === 'write' ? supplied : ''
        if (value === undefined) throw new Error('Missing resource: ' + path)
        const data = typeof value === 'string' || ArrayBuffer.isView(value) || value instanceof ArrayBuffer
            ? Buffer.from(value) : Buffer.from(await new Response(value).arrayBuffer())
        return await serial(state, async () => {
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
            const result = await append(state, resource, path, data)
            return onlyIfMissing ? { cached: true } : result
        })
    }
    async function deleted(request) {
        const state = await getLog(scope(request))
        const record = state.latest.get(resolvePath(request))
        return record?.request.operation === 'delete'
    }
    async function recoverDirectory(directory) { schedule(await getLog(directory)) }
    return { execute, idle, deleted, recoverDirectory }
}


const fileKinds = new Set(['file', 'leaf', 'branch', 'root', 'roots'])
const operations = new Set(['read', 'write', 'delete', 'has', 'list', 'clear', 'invalidate'])

function validateShape({ operation, kind, uuid } = {}) {
    if (!operations.has(operation)) throw new Error(`Unsupported disk operation: ${operation}`)

    const directoryOperation = operation === 'list' || operation === 'clear'
    const expectedKind = directoryOperation ? 'directory' : 'file'
    if (directoryOperation ? kind !== expectedKind : !fileKinds.has(kind)) throw new Error(`Disk ${operation} requires kind "${expectedKind}"`)
    if (!directoryOperation && kind !== 'file' && kind !== 'roots' && (typeof uuid !== 'string' || !uuid))
        throw new TypeError(`Disk ${kind} requires uuid`)
    return { directoryOperation, kind }
}

/** Validate and resolve the canonical relative persistence path. */
export function persistencePath(request) {
    const { operation, kind, uuid, organizationId, primary, path } = request
    const { directoryOperation } = validateShape(request)
    if (operation === 'clear') return undefined
    if (directoryOperation || kind === 'file') return relativePath(path, operation === 'list')
    const organization = organizationId === undefined ? '' : `${encodeComponent(organizationId)}/`
    if (kind === 'roots') return `${organization}roots.json`
    if (typeof primary !== 'string' || !primary) throw new TypeError('Disk root, branch and leaf requests require primary')
    const owner = `${organization}${encodeComponent(primary)}/`
    if (kind === 'root') {
        if (uuid !== primary) throw new Error('Root uuid must equal primary')
        return `${owner}root.json`
    }
    if (kind === 'branch' && uuid === primary) throw new Error('Use root kind for the primary resource')
    const id = kind === 'leaf' ? encodeUuid(uuid) : encodeComponent(uuid)
    return `${owner}${kind}/${id}.json`
}

const encodeComponent = value => encodeURIComponent(value).replaceAll('.', '%2E')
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


import { readFile, readdir, unlink, rm, opendir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { homedir } from 'node:os'

const awarenessIdentities = new WeakMap()
const resolvedAwareness = new WeakMap()
const awarenessArrays = ['roots', 'root', 'branch', 'leaf']
const awarenessArray = ({ kind }) => awarenessArrays.includes(kind) ? kind : undefined
const awarenessUuid = (...identity) => 'awareness-' + createHash('sha256')
    .update(JSON.stringify(identity)).digest('hex').slice(0, 32)

function isAwarenessResource(awareness, { kind, primary, uuid }, rootPrimary) {
    return awareness.primaries.has(primary) || awareness.primaries.has(uuid) ||
        uuid === awareness.storage || uuid === awareness.database ||
        ((kind === 'root' || kind === 'branch') && (awareness.parentPrimaries.has(primary) || rootPrimary === primary))
}

// Resolve native hierarchy identities per runtime and organization.
// Keep the shared storage Tree distinct from awareness-owned Trees.
export async function resolveAwareness(execute, organizationId) {
    if (typeof execute !== 'function' || !organizationId) return
    let organizations = awarenessIdentities.get(execute)
    if (!organizations) awarenessIdentities.set(execute, organizations = new Map())
    if (organizations.has(organizationId)) return organizations.get(organizationId)
    const pending = Promise.resolve().then(async () => {
        const scope = { storage: 'system', organizationId, _dbAwareness: true }
        const arrays = {}
        const primaries = new Set()
        for (const name of awarenessArrays) {
            const arrayRequest = { ...scope, storage: 'system', database: 'awareness',
                execute: 'db.array.read', array: { name } }
            let result = await execute(arrayRequest)
            let array = result.success && result.array?.find(value => value.name === name)
            if (!array) {
                result = await execute({ ...arrayRequest, execute: 'db.array.create' })
                array = result.success && result.array?.find(value => value.name === name)
            }
            if (!array?.uuid) throw new Error(result?.error?.join?.(', ') || 'Cannot resolve awareness array: ' + name)
            arrays[name] = { uuid: array.uuid, primary: array.uuid, parent: array.parent }
            primaries.add(array.uuid)
        }
        const databaseUuid = arrays.roots.parent
        if (!databaseUuid || awarenessArrays.some(name => arrays[name].parent !== databaseUuid))
            throw new Error('Awareness arrays do not share a database parent')
        const databaseResult = await execute({ ...scope, storage: 'system', execute: 'db.database.read',
            database: { uuid: databaseUuid } })
        const database = databaseResult.success && databaseResult.database?.find(value => value.uuid === databaseUuid)
        if (!database?.parent) throw new Error(databaseResult?.error?.join?.(', ') || 'Cannot resolve awareness storage parent')
        primaries.add(database.uuid)
        primaries.add(database.parent)
        return { storage: database.parent, database: database.uuid, arrays, primaries,
            parentPrimaries: new Set([database.parent]) }
    })
    organizations.set(organizationId, pending)
    try {
        const identity = await pending
        let resolved = resolvedAwareness.get(execute)
        if (!resolved) resolvedAwareness.set(execute, resolved = new Map())
        resolved.set(organizationId, identity)
        return identity
    }
    catch (error) {
        if (organizations.get(organizationId) === pending) organizations.delete(organizationId)
        throw error
    }
}

// Phase one: mirror native resource operations through ordinary DB CRUD.
// Runtime binding remains deferred until initialization and shared-parent handling are validated.
export async function mirrorAwareness(execute, server, request, rootPrimary) {
    if (typeof execute !== 'function' || server?.id == null || !request.organizationId) return
    const { operation, kind, uuid, primary, organizationId, path } = request
    if (!['read', 'write', 'delete'].includes(operation)) return
    const array = awarenessArray(request)
    if (!array) return
    const awareness = await resolveAwareness(execute, organizationId)
    if (!awareness) return
    if (isAwarenessResource(awareness, request, rootPrimary)) return
    const serverId = String(server.id)
    const workerId = server.workerId ?? 1
    const identity = awarenessUuid(serverId, primary, kind, uuid)
    const object = operation === 'delete' ? { uuid: identity } : {
        uuid: identity, resourceId: uuid, primary, kind, path, serverId,
        ...(server.clusterId == null ? {} : { clusterId: server.clusterId })
    }
    const result = await execute({
        execute: operation === 'delete' ? 'db.object.delete' : 'db.object.update',
        organizationId, storage: 'system', database: 'awareness',
        array: { uuid: awareness.arrays[array].uuid },
        _dbAwareness: true,
        ...(operation === 'delete' ? {} : { upsert: true }),
        object
    })
    if (!result?.success) throw new Error(result?.error?.join?.(', ') || 'Awareness CRUD failed')
    if (operation !== 'delete') {
        const workers = await execute({ execute: 'db.object.update', organizationId, storage: 'system',
            database: 'awareness', array: { uuid: awareness.arrays[array].uuid }, _dbAwareness: true,
            object: { uuid: identity, $addToSet: { workers: workerId } } })
        if (!workers?.success) throw new Error(workers?.error?.join?.(', ') || 'Awareness worker update failed')
        return workers
    }
    return result
}

// Only discover peers after awareness has initialized. Never recursively
// discover resources while querying the awareness hierarchy itself.
async function acquireAwareness(context, request) {
    const execute = context.awarenessExecute
    const server = context.awarenessServer
    const { organizationId, kind, primary, uuid } = request
    const array = awarenessArray(request)
    if (!array || typeof server?.send !== 'function') return
    const awareness = typeof execute === 'function' ? resolvedAwareness.get(execute)?.get(organizationId) : undefined
    const payload = { execute: 'db.persistence.read', organizationId, kind, primary, uuid }
    if (awareness && server.id != null && !isAwarenessResource(awareness, request, context.awarenessRootPrimary)) {
        try {
            const result = await execute({
                execute: 'db.object.read', organizationId, storage: 'system',
                database: 'awareness', array: { uuid: awareness.arrays[array].uuid },
                _dbAwareness: true,
                filter: { query: { primary, resourceId: uuid, kind }, limit: 0 }
            })
            for (const location of result?.success ? result.object ?? [] : []) {
                if (location.serverId == null || String(location.serverId) === String(server.id)) continue
                try {
                    const response = await server.send({
                        ...payload, server: location.serverId,
                        ...(location.clusterId == null ? {} : { cluster: location.clusterId }),
                        ...(location.workers?.length ? { worker: location.workers[0] } : {})
                    })
                    if (response?.success === true && typeof response.data === 'string' && response.data !== '') return response.data
                } catch {}
            }
        } catch {}
    }
    if (server.host) {
        try {
            const response = await server.send({ ...payload, host: server.host })
            if (response?.success === true && typeof response.data === 'string' && response.data !== '') return response.data
        } catch {}
    }
}


export async function init(options = {}) {
    const awarenessContext = { awarenessExecute: options.awarenessExecute, awarenessServer: options.server }
    const notifications = new Set()
    let closing = false
    function notify(request) {
        if (closing || request._dbAwareness || typeof awarenessContext.awarenessExecute !== 'function') return
        let pending
        pending = Promise.resolve().then(() => mirrorAwareness(awarenessContext.awarenessExecute, awarenessContext.awarenessServer, request))
            .catch(options.onError ?? console.error).finally(() => notifications.delete(pending))
        notifications.add(pending)
    }
    const root = resolve(options.directory ?? join(homedir(), '.cocreate', 'db'))
    await mkdir(root, { recursive: true })
    const directories = new Set([root])
    async function ensureDirectory(directory) {
        if (directories.has(directory)) return
        await mkdir(directory, { recursive: true })
        directories.add(directory)
    }
    const external = new Map()
    let running, failure, sequence = 0, clearing
    const resolvePath = request => {
        const key = persistencePath(request)
        if (key === undefined) return
        return join(['file', 'directory'].includes(request.kind) ? root : resolve(request.path ?? root), key)
    }
    const keyFor = resolvePath
    const getTargets = options.getTargets ?? (async payload => [])
    async function physical(request, path = resolvePath(request)) {
        switch (request.operation) {
            case 'read': return readFile(path, request.bytes ? undefined : 'utf8')
            case 'has': try { await stat(path); return true } catch (error) {
                if (isMissingDiskError(error)) return false
                throw error
            }
            case 'list': try { return await readdir(path) } catch (error) {
                if (isMissingDiskError(error)) return []
                throw error
            }
            case 'clear':
                await rm(root, { recursive: true, force: true })
                await mkdir(root, { recursive: true })
                directories.clear(); directories.add(root)
                return true
            case 'delete': await unlink(path).catch(error => { if (!isMissingDiskError(error)) throw error }); return true
            case 'write': {
                await ensureDirectory(dirname(path))
                const temporary = path + '.' + process.pid + '.' + sequence++ + '.tmp'
                try { await writeFile(temporary, request.data); await rename(temporary, path) }
                finally { await unlink(temporary).catch(error => { if (!isMissingDiskError(error)) throw error }) }
                return true
            }
        }
    }
    function scheduleExternal() {
        if (running || failure || !external.size) return
        running = (async () => {
            for (const [key, resource] of external) {
                const destinations = await getTargets(resource)
                if (!destinations.length) {
                    if (external.get(key) === resource) external.delete(key)
                    continue
                }
                const data = resource.operation === 'write'
                    ? await physical({ ...resource, operation: 'read', bytes: true }) : undefined
                if (external.get(key) !== resource) continue
                const payload = data === undefined ? resource : { ...resource, data }
                for (const target of destinations) {
                    if (external.get(key) !== resource) break
                    await target.execute(payload)
                }
                if (external.get(key) === resource) external.delete(key)
            }
        })().catch(error => { failure = error; (options.onError ?? console.error)(error) })
            .finally(() => { running = undefined; scheduleExternal() })
    }
    function publish(request) {
        if (request.bucketCache || request.serverId !== undefined || request.workerId !== undefined || !['roots', 'root', 'branch', 'leaf'].includes(request.kind)) return
        const { data, ...resource } = request
        external.set(keyFor(resource), resource)
        scheduleExternal()
    }
    const disk = createStorage(async (request, path) => {
        const result = await physical(request, path)
        if (['write', 'delete'].includes(request.operation)) { publish(request); notify(request) }
        return result
    }, { ...options, resolvePath })
    async function execute(request) {
        const { operation } = request
        if (operation === 'clear') {
            if (clearing) await clearing
            clearing = (async () => {
                await idle()
                external.clear()
                return await disk.execute(request)
            })()
            try { return await clearing } finally { clearing = undefined }
        }
        if (clearing) await clearing
        if (['write', 'delete', 'invalidate'].includes(operation)) {
            external.delete(keyFor(request))
            if (operation !== 'invalidate' && request.serverId === undefined && request.workerId !== undefined)
                return disk.execute({ ...request, operation: 'invalidate' })
            return disk.execute(request)
        }
        let data
        try { data = await disk.execute(request) }
        catch (error) { if (!isMissingDiskError(error)) throw error }
        if (!['read', 'has', 'list'].includes(operation)) return data
        if (operation === 'read' ? data !== undefined : operation === 'has' ? data : data?.length) {
            if (operation === 'read') notify(request)
            return data
        }
        if (request.localOnly || await disk.deleted(request) || external.get(keyFor(request))?.operation === 'delete')
            return operation === 'has' ? false : operation === 'list' ? [] : undefined
        if (operation === 'read' && !request._dbAwareness) data = await acquireAwareness(awarenessContext, request)
        if (data === undefined || operation !== 'read') {
            for (const target of await getTargets(request)) {
                data = await target.execute(request)
                if (operation === 'read' ? data !== undefined : operation === 'has' ? data : data?.length) break
            }
        }
        if (operation === 'read' && data !== undefined) {
            const latest = await disk.execute(request)
            if (latest !== undefined || await disk.deleted(request)) return latest
            const cached = await disk.execute({ ...request, operation: 'write', data,
                bucketCache: true, onlyIfMissing: true })
            if (!cached.cached) return cached.deleted ? undefined : cached.data
        }
        return data ?? (operation === 'has' ? false : operation === 'list' ? [] : undefined)
    }
    async function idle() {
        for (;;) {
            await disk.idle()
            while (running) await running
            const pending = [...notifications]
            if (pending.length) { await Promise.all(pending); continue }
            if (failure) throw failure
            return
        }
    }
    async function discover(directory, depth = 0) {
        if (depth > 3) return
        for await (const entry of await opendir(directory)) {
            if (!entry.isDirectory()) continue
            const child = join(directory, entry.name)
            if (entry.name === 'log') await disk.recoverDirectory(child)
            else if (!['leaf', 'branch'].includes(entry.name)) await discover(child, depth + 1)
        }
    }
    await discover(root)
    await disk.idle()
    return { execute, async close() { closing = true; await idle() } }
}
export const emptyPersistence = Object.freeze({
    execute(request) {
        if (request.operation === 'read') return undefined
        if (request.operation === 'has') return false
        if (request.operation === 'list') return []
        return request
    },
    async close() {}
})
