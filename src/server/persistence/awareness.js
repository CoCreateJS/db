import { createHash } from 'node:crypto'

const awarenessArrays = ['roots', 'root', 'branch', 'leaf']
const awarenessArray = ({ kind }) => awarenessArrays.includes(kind) ? kind : undefined
const awarenessUuid = (...identity) => 'awareness-' + createHash('sha256')
    .update(JSON.stringify(identity)).digest('hex').slice(0, 32)

const awarenessAddress = Object.freeze({ storage: 'system', database: 'awareness' })

function isAwarenessResource({ roots }) {
    return roots?.storage === awarenessAddress.storage &&
        (roots.database === undefined || roots.database === awarenessAddress.database)
}

// Resolving awareness itself traverses the shared top-level hierarchy.
function isSharedHierarchyRead({ operation, roots, kind }) {
    return operation === 'read' && (kind === 'roots' || (roots && Object.keys(roots).length === 0))
}

export async function mirrorAwareness(execute, server, request) {
    if (typeof execute !== 'function' || server?.id == null || !request.organizationId) return
    const { operation, kind, uuid, root, organizationId, path } = request
    if (!['read', 'write', 'delete'].includes(operation)) return
    const array = awarenessArray(request)
    if (!array) return
    if (isSharedHierarchyRead(request) || isAwarenessResource(request)) return
    const serverId = String(server.id)
    const workerId = server.workerId ?? 1
    const identity = awarenessUuid(serverId, root, kind, uuid)
    const object = operation === 'delete' ? { uuid: identity } : {
        uuid: identity, resourceId: uuid, root, kind, path, serverId,
        ...(server.clusterId == null ? {} : { clusterId: server.clusterId })
    }
    const result = await execute({
        execute: operation === 'delete' ? 'db.object.delete' : 'db.object.update',
        organizationId, ...awarenessAddress,
        array: { name: array },
        ...(operation === 'delete' ? {} : { upsert: true }),
        object
    })
    if (!result?.success) throw new Error(result?.error?.join?.(', ') || 'Awareness CRUD failed')
    if (operation !== 'delete') {
        const workers = await execute({ execute: 'db.object.update', organizationId, ...awarenessAddress,
            array: { name: array },
            object: { uuid: identity, $addToSet: { workers: workerId } } })
        if (!workers?.success) throw new Error(workers?.error?.join?.(', ') || 'Awareness worker update failed')
        return workers
    }
    return result
}

// Discover peers through ordinary CRUD without resolving a separate identity registry.
async function acquireAwareness(context, request) {
    const execute = context.awarenessExecute
    const server = context.awarenessServer
    const { organizationId, kind, root, uuid } = request
    const array = awarenessArray(request)
    if (!array || typeof server?.send !== 'function') return
    const payload = { execute: 'db.persistence.read', organizationId, kind, root, uuid, localOnly: true }
    if (!isSharedHierarchyRead(request) && !isAwarenessResource(request) && typeof execute === 'function' && server.id != null) {
        try {
            const result = await execute({
                execute: 'db.object.read', organizationId, ...awarenessAddress,
                array: { name: array },
                        filter: { query: { root, resourceId: uuid, kind }, limit: 0 }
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


export function initAwareness(options) {
    const awarenessContext = { awarenessExecute: options.awarenessExecute, awarenessServer: options.server }
    const notifications = new Set()
    function notify(request) {
        if (typeof awarenessContext.awarenessExecute !== 'function') return
        if (isAwarenessResource(request) || isSharedHierarchyRead(request)) return
        let pending
        pending = Promise.resolve().then(() => mirrorAwareness(awarenessContext.awarenessExecute, awarenessContext.awarenessServer, request))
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
