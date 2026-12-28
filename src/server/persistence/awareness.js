const awarenessKinds = ['sprout', 'leaf']
const awarenessArray = ({ kind }) => awarenessKinds.includes(kind) ? 'objects' : undefined

const awarenessAddress = Object.freeze({ storage: 'system', database: 'awareness' })
const addressKeys = ['storage', 'database', 'array', 'object']

function resourceAddress({ kind, uuid, seeds }) {
    const address = Object.fromEntries(addressKeys.slice(0, 3)
        .filter(key => seeds?.[key] !== undefined)
        .map(key => [key, seeds[key]]))
    if (kind === 'leaf') address.object = uuid
    return address
}

function exactAddress(address) {
    return Object.fromEntries(addressKeys.map(key => [key,
        Object.hasOwn(address, key) ? address[key] : { $exists: false }
    ]))
}

const scopeDimensions = Object.freeze({
    storage: [],
    database: ['storage'],
    array: ['storage', 'database'],
    object: ['storage', 'database', 'array']
})

function scopeAddress(payload, resource) {
    const address = {}
    for (const key of scopeDimensions[resource]) {
        const value = key === 'array' && typeof payload.array === 'object'
            ? payload.array?.name : payload[key]
        if (value !== undefined) address[key] = value
    }
    return address
}

function recordIds(value) {
    const records = Array.isArray(value) ? value : value && typeof value === 'object' ? [value] : []
    return [...new Set(records.map(record => record?.uuid).filter(uuid => typeof uuid === 'string' && uuid))]
}

function queryIds(value) {
    if (typeof value === 'string' && value) return [value]
    if (value && typeof value === 'object') {
        if (typeof value.$eq === 'string' && value.$eq) return [value.$eq]
        if (Array.isArray(value.$in)) return [...new Set(value.$in.filter(uuid => typeof uuid === 'string' && uuid))]
    }
    return []
}

function scopeName(value) {
    if (typeof value === 'string' && value) return value
    return typeof value?.name === 'string' && value.name ? value.name : undefined
}

function readAddress(payload, resource) {
    if (resource === 'persistence') {
        if (!['sprout', 'leaf'].includes(payload.kind)) return
        return resourceAddress({ kind: payload.kind, uuid: payload.uuid, seeds: payload.seeds })
    }
    const address = scopeAddress(payload, resource)
    if (resource !== 'object') {
        const name = scopeName(payload[resource])
        if (name !== undefined) {
            address[resource] = name
            return address
        }
    }
    const ids = [
        ...recordIds(payload[resource]),
        ...queryIds(payload.filter?.query?.uuid)
    ]
    const unique = [...new Set(ids)]
    if (unique.length) address.object = { $in: unique }
    return address
}

/** Return native holders matching the resolved resource addresses in a DB payload. */
export async function getAwareness(execute, payload = {}) {
    if (typeof execute !== 'function') throw new TypeError('Awareness query requires DB execute')
    const match = /^db\.(storage|database|array|object)\.(create|read|update|delete)$/.exec(payload.execute ?? '')
    const persistenceRead = payload.execute === 'db.persistence.read'
    if (!match && !persistenceRead) return []

    let address
    if (persistenceRead) address = readAddress(payload, 'persistence')
    else {
        const [, resource, operation] = match
        if (operation === 'create') address = scopeAddress(payload, resource)
        else if (operation === 'read') address = readAddress(payload, resource)
        else {
            // Mutation dispatch receives resolved batches: creates have a create
            // method; updates and deletes carry the affected Leaf UUIDs.
            if (payload.upsert === true) throw new Error('Awareness discovery requires a resolved upsert outcome')
            const records = operation === 'update' ? payload.$update ?? payload.object : payload.object
            const ids = recordIds(records)
            if (!ids.length) return []
            address = scopeAddress(payload, resource)
            address.object = { $in: ids }
        }
    }
    if (!address) return []

    const result = await execute({
        execute: 'db.object.read',
        organizationId: payload.organizationId,
        ...(payload.host === undefined ? {} : { host: payload.host }),
        storage: 'system',
        database: 'awareness',
        array: 'objects',
        filter: { query: exactAddress(address), limit: 0 }
    })
    if (!result?.success) {
        const error = new Error(result?.error?.join?.(', ') || 'Awareness query failed')
        error.result = result
        throw error
    }
    return Array.isArray(result.object) ? result.object : []
}

function isAwarenessResource({ seeds }) {
    return seeds?.storage === awarenessAddress.storage &&
        (seeds.database === undefined || seeds.database === awarenessAddress.database)
}

function isAwarenessSprout(request) {
    return request.kind === 'sprout' && request.seeds?.storage === awarenessAddress.storage &&
        request.seeds.database === awarenessAddress.database
}

// Resolving awareness itself traverses the shared top-level hierarchy.
function isSharedHierarchyRead({ operation, seeds }) {
    return operation === 'read' && seeds && Object.keys(seeds).length === 0
}

export async function dbAwareness(execute, server, request) {
    if (typeof execute !== 'function' || server?.id == null || !request.organizationId) return
    const { operation, organizationId } = request
    if (!['read', 'write', 'delete'].includes(operation)) return
    const array = awarenessArray(request)
    if (!array) return
    if (isSharedHierarchyRead(request) || (isAwarenessResource(request) && !isAwarenessSprout(request))) return
    const address = resourceAddress(request)
    const holder = {
        serverId: String(server.id),
        ...(server.clusterId == null ? {} : { clusterId: server.clusterId }),
        ...(server.workerId == null ? {} : { workerId: server.workerId })
    }
    const query = {
        ...exactAddress(address),
        serverId: holder.serverId,
        clusterId: holder.clusterId ?? { $exists: false },
        workerId: holder.workerId ?? { $exists: false }
    }
    const result = await execute({
        execute: operation === 'delete' ? 'db.object.delete' : 'db.object.update',
        organizationId, ...awarenessAddress,
        array: { name: array },
        filter: { query, limit: 0 },
        ...(operation === 'delete' ? {} : {
            awaitIndex: true,
            upsert: true,
            object: { ...address, ...holder }
        })
    })
    if (!result?.success) throw new Error(result?.error?.join?.(', ') || 'Awareness CRUD failed')
    return result
}

// Discover peers through ordinary CRUD without resolving a separate identity registry.
async function acquireAwareness(context, request) {
    const execute = context.awarenessExecute
    const server = context.awarenessServer
    const { organizationId, kind, seed, uuid, seeds, path, key } = request
    const array = awarenessArray(request)
    if (!array || typeof server?.send !== 'function') return
    const payload = { execute: 'db.persistence.read', organizationId, kind, seed, uuid,
        ...(seeds === undefined ? {} : { seeds }),
        ...(path === undefined ? {} : { path }),
        ...(key === undefined ? {} : { key }),
        localOnly: true }
    if (!isSharedHierarchyRead(request) && !isAwarenessResource(request) && typeof execute === 'function' && server.id != null) {
        try {
            const result = await execute({
                execute: 'db.object.read', organizationId, ...awarenessAddress,
                array: { name: array },
                        filter: { query: { seed, resourceId: uuid, kind }, limit: 0 }
            })
            for (const location of result?.success ? result.object ?? [] : []) {
                if (location.serverId == null || String(location.serverId) === String(server.id)) continue
                try {
                    const response = await server.send({
                        ...payload, server: location.serverId,
                        ...(location.clusterId == null ? {} : { cluster: location.clusterId }),
                        ...(location.workerId == null ? {} : { worker: location.workerId })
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


export function initAwareness(options) {
    const awarenessContext = { awarenessExecute: options.awarenessExecute, awarenessServer: options.server }
    const notifications = new Set()
    const registering = new Set()
    const registered = new Set()
    function notify(request) {
        if (typeof awarenessContext.awarenessExecute !== 'function') return
        if ((isAwarenessResource(request) && !isAwarenessSprout(request)) || isSharedHierarchyRead(request)) return
        const key = isAwarenessSprout(request) && JSON.stringify([
            request.organizationId, request.seed, request.uuid,
            awarenessContext.awarenessServer?.id,
            awarenessContext.awarenessServer?.clusterId ?? null,
            awarenessContext.awarenessServer?.workerId ?? null
        ])
        if (key && (registering.has(key) || registered.has(key))) return
        if (key) registering.add(key)
        let pending
        pending = Promise.resolve().then(async () => {
            const result = await dbAwareness(awarenessContext.awarenessExecute, awarenessContext.awarenessServer, request)
            if (key && result?.success) registered.add(key)
        })
            .catch(options.onError ?? console.error).finally(() => {
                notifications.delete(pending)
                if (key) registering.delete(key)
            })
        notifications.add(pending)
    }
    return {
        notify,
        acquire: request => acquireAwareness(awarenessContext, request),
        async idle() {
            const pending = [...notifications]
            if (!pending.length) return false
            await Promise.all(pending)
            return true
        }
    }
}
