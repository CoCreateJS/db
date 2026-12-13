import { createHash } from 'node:crypto'

/** Initialize the local adapter for the current runtime. */
export async function initPersistence(options) {
    const { init } = await import('#db-persistence')
    return init(options)
}

// DB supplies logical identities and the configured storage scope only.
export function persistenceRequest(context, { operation, kind, uuid, primary, data }, path = context.path) {
    const organization = context.organizationId ?? context.uuid
    const request = { operation, kind, path, uuid: uuid ?? context.uuid ?? organization,
        primary: primary ?? context.uuid ?? organization ?? 'roots' }
    if (data !== undefined) request.data = data
    if (organization !== undefined) request.organizationId = organization
    return request
}

const resourceOf = (context, resource) => resource ?? context.persistence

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

function notifyAwareness(context, request) {
    // Opt-in until runtime binding and bootstrap validation are complete.
    if (typeof context.awarenessExecute !== 'function') return
    if (!context.awarenessRootPrimary) return
    Promise.resolve().then(() => mirrorAwareness(context.awarenessExecute, context.awarenessServer, request, context.awarenessRootPrimary))
        .catch(() => {})
}


export async function executePersistence(context, request, resource, path) {
    try {
        const normalized = persistenceRequest(context, request, path)
        const adapter = resourceOf(context, resource)
        const discover = normalized.operation === 'read' && adapter !== emptyPersistence &&
            typeof context.awarenessServer?.send === 'function' ? () => acquireAwareness(context, normalized) : undefined
        let result
        try {
            result = await adapter.execute(discover && adapter.awarenessRead ? { ...normalized, awarenessRead: discover } : normalized)
        } catch (error) {
            const missing = error?.code === 'ENOENT' || error?.code === 'NotFound' || error?.name === 'NotFoundError'
            if (!discover || adapter.awarenessRead || !missing) throw error
        }
        if (discover && !adapter.awarenessRead && result == null) {
            result = await discover()
            if (result != null) await adapter.execute({ ...normalized, operation: 'write', data: result, bucketCache: true })
        }
        if (normalized.operation === 'read' && result != null && result !== '') notifyAwareness(context, normalized)
        return result
    }
    catch (error) {
        const missing = error?.code === 'ENOENT' || error?.code === 'NotFound' || error?.name === 'NotFoundError'
        if (missing && request.operation === 'read') return undefined
        if (missing && request.operation === 'has') return false
        throw error
    }
}

export const emptyPersistence = Object.freeze({
    queue: new Map(),
    execute(request) {
        if (request.operation === 'read') return undefined
        if (request.operation === 'has') return false
        if (request.operation === 'list') return []
        return request
    }
})

// Storage owns acceptance and errors. Even a misbehaving optional consumer must
// not turn an accepted memory mutation into an indexing/CRUD failure.
export function submitPersistence(context, operation, resource, path) {
    try {
        const adapter = resourceOf(context, resource)
        if (adapter === emptyPersistence && typeof context.awarenessExecute !== 'function') return
        const request = persistenceRequest(context, operation, path)
        if (adapter === emptyPersistence) {
            notifyAwareness(context, request)
            return
        }
        const accepted = adapter.execute(request)
        Promise.resolve(accepted).then(result => {
            if (result !== false && result?.accepted !== false) notifyAwareness(context, request)
        }).catch(console.error)
    }
    catch (error) { console.error(error) }
}

export function queuedPersistence(context, uuid = context.uuid ?? context.organizationId ?? 'roots') {
    const queue = resourceOf(context).queue
    const organizationId = context.organizationId ?? context.uuid
    let count = 0
    for (const request of queue.values()) {
        if (request.primary === uuid && request.organizationId === organizationId &&
            request.path === context.path) count++
    }
    return count
}
