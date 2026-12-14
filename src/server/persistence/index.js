import { createHash } from 'node:crypto'
import { initDisk, isMissingDiskError } from './disk.js'
export { persistencePath, relativePath, pathSegments, isMissingDiskError } from './disk.js'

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
    const disk = await initDisk(options, request => { publish(request); notify(request) })
    const { resolvePath, physical } = disk
    const external = new Map()
    let running, failure, clearing
    const keyFor = resolvePath
    const getTargets = options.getTargets ?? (async payload => [])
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
    await disk.recover()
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
