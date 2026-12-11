/** Initialize the local adapter for the current runtime. */
export async function initPersistence(options) {
    const { init } = await import('#db-persistence')
    return init(options)
}

// DB supplies logical identities and the configured storage scope only.
export function persistenceRequest(context, { operation, kind, uuid, primary, data }, path = context.path) {
    const organization = context.organizationId ?? context.uuid
    const request = { operation, kind, path, uuid: uuid ?? context.uuid ?? organization,
        primary: primary ?? context.uuid ?? organization ?? 'roots', data }
    if (organization !== undefined) request.organizationId = organization
    return request
}

const resourceOf = (context, resource) => resource ?? context.persistence

// Phase one: mirror native resource operations through ordinary DB CRUD.
// The runtime binding and recursion exclusion are follow-up integration work.
export function mirrorAwareness(execute, server, request) {
    if (typeof execute !== 'function' || server?.id == null || !request.organizationId) return
    const { operation, kind, uuid, primary, organizationId, path } = request
    if (!['read', 'write', 'delete'].includes(operation)) return
    const array = kind === 'leaf' ? 'leaves' : kind === 'branch' ? 'branches' : kind === 'config' ? 'roots' : undefined
    if (!array) return
    const serverId = String(server.id)
    const workerId = server.workerId ?? 1
    const identity = 'awareness-' + [serverId, workerId, primary, kind, uuid].map(encodeURIComponent).join('-')
    const object = operation === 'delete' ? { uuid: identity } : {
        uuid: identity, resourceId: uuid, primary, kind, path, serverId, workerId,
        ...(server.clusterId == null ? {} : { clusterId: server.clusterId })
    }
    return execute({
        execute: operation === 'delete' ? 'db.object.delete' : 'db.object.update',
        organizationId, storage: 'system', database: 'awareness', array,
        _dbAwareness: true,
        ...(operation === 'delete' ? {} : { upsert: true }),
        object
    })
}

function notifyAwareness(context, request) {
    // Opt-in until the runtime binding and self-registration guard are complete.
    if (typeof context.awarenessExecute !== 'function') return
    Promise.resolve().then(() => mirrorAwareness(context.awarenessExecute, context.awarenessServer, request))
        .catch(console.error)
}


export async function executePersistence(context, request, resource, path) {
    try {
        const normalized = persistenceRequest(context, request, path)
        const result = await resourceOf(context, resource).execute(normalized)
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
    queue: Object.freeze(Object.create(null)),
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
        if (adapter !== emptyPersistence) {
            const request = persistenceRequest(context, operation, path)
            const accepted = adapter.execute(request)
            Promise.resolve(accepted).then(result => {
                if (result !== false && result?.accepted !== false) notifyAwareness(context, request)
            }).catch(console.error)
        }
    }
    catch (error) { console.error(error) }
}

export const queuedPersistence = (context, uuid = context.uuid ?? context.organizationId ?? 'roots') =>
    resourceOf(context).queue[uuid]?.size ?? 0
