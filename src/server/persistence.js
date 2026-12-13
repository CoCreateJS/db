import { createHash } from 'node:crypto'
import { mkdir, open, rename, writeFile, truncate, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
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
            const directory = scope({ ...request, operation: 'read', kind: 'root', uuid: request.primary })
            let count = 0
            for (const record of queue.values()) if (dirname(record.log.filename) === directory) count++
            return count
        },
        deleted: request => queue.get(resolvePath(request))?.request.operation === 'delete',
        recover: request => serial(async () => schedule(await getLog(scope(request)))),
        recoverDirectory: directory => serial(async () => schedule(await getLog(directory)))
    }
}


const fileKinds = new Set(['file', 'leaf', 'branch', 'root', 'roots'])
const operations = new Set(['read', 'write', 'delete', 'has', 'list', 'clear', 'cancel', 'harvest'])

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


import { readFile, readdir, unlink, rm, link, opendir } from 'node:fs/promises'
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
    function notify(request) {
        if (request._dbAwareness || typeof awarenessContext.awarenessExecute !== 'function') return
        Promise.resolve().then(() => mirrorAwareness(awarenessContext.awarenessExecute, awarenessContext.awarenessServer, request))
            .catch(options.onError ?? console.error)
    }
    const root = resolve(options.directory ?? join(homedir(), '.cocreate', 'db'))
    await mkdir(root, { recursive: true })
    const external = new Map()
    let running, failure, sequence = 0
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
            case 'clear': await rm(root, { recursive: true, force: true }); await mkdir(root, { recursive: true }); return true
            case 'delete': await unlink(path).catch(error => { if (!isMissingDiskError(error)) throw error }); return true
            case 'write': {
                await mkdir(dirname(path), { recursive: true })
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
        if (request.operation === 'invalidate') request = { ...request, operation: 'cancel' }
        const { operation } = request
        if (operation === 'clear') {
            await idle()
            return disk.execute(request)
        }
        if (['write', 'delete', 'cancel'].includes(operation)) {
            external.delete(keyFor(request))
            if (operation !== 'cancel' && request.serverId === undefined && request.workerId !== undefined)
                return disk.execute({ ...request, operation: 'cancel' })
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
        if (request.localOnly || disk.deleted(request) || external.get(keyFor(request))?.operation === 'delete')
            return operation === 'has' ? false : operation === 'list' ? [] : undefined
        if (operation === 'read' && !request._dbAwareness) data = await acquireAwareness(awarenessContext, request)
        if (data === undefined || operation !== 'read') {
            for (const target of await getTargets(request)) {
                data = await target.execute(request)
                if (operation === 'read' ? data !== undefined : operation === 'has' ? data : data?.length) break
            }
        }
        if (operation === 'read' && data !== undefined)
            await disk.execute({ ...request, operation: 'write', data, bucketCache: true })
        return data ?? (operation === 'has' ? false : operation === 'list' ? [] : undefined)
    }
    async function idle() {
        await disk.idle()
        while (running) await running
        if (failure) throw failure
    }
    async function initializeRoots(request) {
        const path = resolvePath(request)
        await mkdir(dirname(path), { recursive: true })
        const temporary = path + '.' + process.pid + '.' + sequence++ + '.tmp'
        try {
            await writeFile(temporary, request.data, { flag: 'wx' })
            try { await link(temporary, path); publish(request) }
            catch (error) { if (error.code !== 'EEXIST') throw error }
            return await readFile(path, 'utf8')
        } finally { await unlink(temporary).catch(error => { if (!isMissingDiskError(error)) throw error }) }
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
    return { ...disk, execute, idle, initializeRoots, localIdle: disk.idle,
        awarenessRead: true, bucketQueue: external,
        deleted: request => disk.deleted(request) || external.get(keyFor(request))?.operation === 'delete' }
}
export const initPersistence = init
export default { init, createStorage }

export const emptyPersistence = Object.freeze({
    execute(request) {
        if (request.operation === 'read') return undefined
        if (request.operation === 'has') return false
        if (request.operation === 'list') return []
        return request
    }
})
