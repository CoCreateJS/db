const awarenessArrays = ['seeds', 'seed', 'branch', 'leaf']
const awarenessArray = ({ kind }) => awarenessArrays.includes(kind) ? kind : undefined

const awarenessAddress = Object.freeze({ storage: 'system', database: 'awareness' })

function isAwarenessResource({ seeds }) {
    return seeds?.storage === awarenessAddress.storage &&
        (seeds.database === undefined || seeds.database === awarenessAddress.database)
}

// Resolving awareness itself traverses the shared top-level hierarchy.
function isSharedHierarchyRead({ operation, seeds, kind }) {
    return operation === 'read' && (kind === 'seeds' || (seeds && Object.keys(seeds).length === 0))
}

export async function dbAwareness(execute, server, request) {
    if (typeof execute !== 'function' || server?.id == null || !request.organizationId) return
    const { operation, kind, uuid, seed, organizationId, path } = request
    if (!['read', 'write', 'delete'].includes(operation)) return
    const array = awarenessArray(request)
    if (!array) return
    if (isSharedHierarchyRead(request) || isAwarenessResource(request)) return
    const serverId = String(server.id)
    const workerId = server.workerId ?? 1
    const query = { resourceId: uuid, seed, kind, serverId, workerId }
    const result = await execute({
        execute: operation === 'delete' ? 'db.object.delete' : 'db.object.update',
        organizationId, ...awarenessAddress,
        array: { name: array },
        filter: { query, limit: 0 },
        ...(operation === 'delete' ? {} : {
            upsert: true,
            object: { ...query, path, ...(server.clusterId == null ? {} : { clusterId: server.clusterId }) }
        })
    })
    if (!result?.success) throw new Error(result?.error?.join?.(', ') || 'Awareness CRUD failed')
    return result
}

async function awarenessLocations(execute, { organizationId, kind, seed, uuid }) {
    const result = await execute({
        execute: 'db.object.read', organizationId, ...awarenessAddress,
        array: { name: awarenessArray({ kind }) },
        filter: { query: { seed, kind, ...(uuid === undefined ? {} : { resourceId: uuid }) }, limit: 0 }
    })
    if (!result?.success) throw new Error(result?.error?.join?.(', ') || 'Awareness query failed')
    return result.object ?? []
}

export async function isUnique(context, request, unique) {
    const { awarenessExecute: execute, awarenessServer: server } = context
    const { organizationId, seed } = request
    const locations = await awarenessLocations(execute, { organizationId, kind: 'branch', seed })
    const targets = new Set()
    const responses = []
    for (const location of locations) {
        if (location.serverId == null) continue
        if (String(location.serverId) === String(server.id) && String(location.workerId ?? 1) === String(server.workerId ?? 1)) continue
        const target = JSON.stringify([location.clusterId, location.serverId, location.workerId])
        if (targets.has(target)) continue
        targets.add(target)
        for (const [key, value] of Object.entries(unique)) {
            responses.push(server.send({
                execute: 'db.object.read', organizationId,
                storage: request.storage, database: request.database, array: request.array,
                unique: true,
                filter: { query: { $and: [{ [key]: { $eq: value } }, ...(request.exclude === undefined ? [] : [{ uuid: { $ne: request.exclude } }])] }, limit: 1 },
                server: location.serverId,
                ...(location.clusterId == null ? {} : { cluster: location.clusterId }),
                ...(location.workerId == null ? {} : { worker: location.workerId })
            }).then(response => ({ key, response }), () => ({ key })))
        }
    }
    const results = await Promise.all(responses)
    const validated = Object.create(null)
    for (const key of Object.keys(unique)) {
        let confirmed = false
        let conflict = false
        let incomplete = false
        for (const response of results) {
            const value = response?.unique?.[key]
            if (response?.success !== true || typeof value !== 'boolean') {
                incomplete = true
                continue
            }
            confirmed = true
            if (!value) conflict = true
        }
        validated[key] = conflict ? false : confirmed && !incomplete ? true : null
    }
    return validated
}

// Discover peers through ordinary CRUD without resolving a separate identity registry.
async function acquireAwareness(context, request) {
    const execute = context.awarenessExecute
    const server = context.awarenessServer
    const { organizationId, kind, seed, uuid } = request
    const array = awarenessArray(request)
    if (!array || typeof server?.send !== 'function') return
    const payload = { execute: 'db.persistence.read', organizationId, kind, seed, uuid, localOnly: true }
    if (!isSharedHierarchyRead(request) && !isAwarenessResource(request) && typeof execute === 'function' && server.id != null) {
        try {
            for (const location of await awarenessLocations(execute, request)) {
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
    function notify(request) {
        if (typeof awarenessContext.awarenessExecute !== 'function') return
        if (isAwarenessResource(request) || isSharedHierarchyRead(request)) return
        let pending
        pending = Promise.resolve().then(() => dbAwareness(awarenessContext.awarenessExecute, awarenessContext.awarenessServer, request))
            .catch(options.onError ?? console.error).finally(() => notifications.delete(pending))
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
