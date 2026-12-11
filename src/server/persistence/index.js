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

const awarenessIdentities = new WeakMap()
const awarenessArrays = ['roots', 'rootBranches', 'branches', 'leaves']

// Resolve native hierarchy identities per runtime and organization.
// Keep the shared storage Tree distinct from awareness-owned Trees.
export async function resolveAwareness(execute, organizationId) {
    if (typeof execute !== 'function' || !organizationId) return
    let organizations = awarenessIdentities.get(execute)
    if (!organizations) awarenessIdentities.set(execute, organizations = new Map())
    if (organizations.has(organizationId)) return organizations.get(organizationId)
    const pending = Promise.resolve().then(async () => {
        const resolve = async (target, name, parentScope) => {
            const request = { storage: 'system', database: 'awareness', ...parentScope, organizationId, _dbAwareness: true }
            let result = await execute({ ...request, execute: 'db.' + target + '.read', [target]: { name } })
            let item = result.success && result[target]?.find(value => value.name === name)
            if (!item) {
                result = await execute({ ...request, execute: 'db.' + target + '.create', [target]: { name } })
                item = result.success && result[target]?.find(value => value.name === name)
            }
            if (!item) {
                result = await execute({ ...request, execute: 'db.' + target + '.read', [target]: { name } })
                item = result.success && result[target]?.find(value => value.name === name)
            }
            if (!item?.uuid) throw new Error('Cannot resolve awareness ' + target + ': ' + name)
            return item
        }
        const storage = await resolve('storage', 'system', {})
        const database = await resolve('database', 'awareness', { storage: 'system' })
        const arrays = {}
        const primaries = new Set([database.uuid])
        for (const name of awarenessArrays) {
            const array = await resolve('array', name, {
                storage: 'system', database: 'awareness'
            })
            arrays[name] = { uuid: array.uuid, primary: array.uuid, parent: array.parent }
            primaries.add(array.uuid)
        }
        return { storage: storage.uuid, database: database.uuid, arrays, primaries, locations: new Map() }
    })
    organizations.set(organizationId, pending)
    try { return await pending }
    catch (error) {
        if (organizations.get(organizationId) === pending) organizations.delete(organizationId)
        throw error
    }
}

// Phase one: mirror native resource operations through ordinary DB CRUD.
// Runtime binding remains deferred until initialization and shared-parent handling are validated.
export async function mirrorAwareness(execute, server, request) {
    if (typeof execute !== 'function' || server?.id == null || !request.organizationId) return
    const { operation, kind, uuid, primary, organizationId, path } = request
    if (!['read', 'write', 'delete'].includes(operation)) return
    const array = kind === 'leaf' ? 'leaves' : kind === 'branch' ? 'branches' : kind === 'config' ? 'roots' : undefined
    if (!array) return
    const awareness = await resolveAwareness(execute, organizationId)
    if (!awareness) return
    // Exclude only awareness-owned resources, not the shared system storage Tree.
    if (awareness.primaries.has(primary) || uuid === awareness.database ||
        awareness.primaries.has(uuid)) return
    const serverId = String(server.id)
    const workerId = server.workerId ?? 1
    const identity = 'awareness-' + [serverId, workerId, primary, kind, uuid].map(encodeURIComponent).join('-')
    const object = operation === 'delete' ? { uuid: identity } : {
        uuid: identity, resourceId: uuid, primary, kind, path, serverId, workerId,
        ...(server.clusterId == null ? {} : { clusterId: server.clusterId })
    }
    // Shared ancestor branches can be read or rewritten by awareness CRUD.
    // Their location has not changed merely because their contents changed.
    // Coalesce identical location transitions, including in-flight CRUD.
    const signature = operation === 'delete' ? null : JSON.stringify(object)
    let location = awareness.locations.get(identity)
    if (!location) {
        location = { signature: undefined, tail: Promise.resolve() }
        awareness.locations.set(identity, location)
    }
    const apply = async () => {
        if (location.signature === signature) return
        const result = await execute({
            execute: operation === 'delete' ? 'db.object.delete' : 'db.object.update',
            organizationId, storage: 'system', database: 'awareness',
            array: { uuid: awareness.arrays[array].uuid },
            _dbAwareness: true,
            ...(operation === 'delete' ? {} : { upsert: true }),
            object
        })
        if (!result?.success) throw new Error(result?.error?.join?.(', ') || 'Awareness CRUD failed')
        location.signature = signature
        return result
    }
    const pending = location.tail.then(apply)
    location.tail = pending.catch(() => {})
    return pending
}

function notifyAwareness(context, request) {
    // Opt-in until runtime binding and bootstrap validation are complete.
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
