import { createHash } from 'node:crypto'

const awarenessIdentities = new WeakMap()
const resolvedAwareness = new WeakMap()
const awarenessArrays = ['roots', 'root', 'branch', 'leaf']
const awarenessArray = ({ kind }) => awarenessArrays.includes(kind) ? kind : undefined
const awarenessUuid = (...identity) => 'awareness-' + createHash('sha256')
    .update(JSON.stringify(identity)).digest('hex').slice(0, 32)

function isAwarenessResource(awareness, { kind, root, uuid }) {
    return awareness.roots.has(root) || awareness.roots.has(uuid) ||
        uuid === awareness.storage || uuid === awareness.database ||
        ((kind === 'root' || kind === 'branch') && awareness.parentRoots.has(root))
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
        const roots = new Set()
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
            arrays[name] = { uuid: array.uuid, root: array.uuid, parent: array.parent }
            roots.add(array.uuid)
        }
        const databaseUuid = arrays.roots.parent
        if (!databaseUuid || awarenessArrays.some(name => arrays[name].parent !== databaseUuid))
            throw new Error('Awareness arrays do not share a database parent')
        const databaseResult = await execute({ ...scope, storage: 'system', execute: 'db.database.read',
            database: { uuid: databaseUuid } })
        const database = databaseResult.success && databaseResult.database?.find(value => value.uuid === databaseUuid)
        if (!database?.parent) throw new Error(databaseResult?.error?.join?.(', ') || 'Cannot resolve awareness storage parent')
        const storageResult = await execute({ ...scope, execute: 'db.storage.read',
            storage: { uuid: database.parent } })
        const storage = storageResult.success && storageResult.storage?.find(value => value.uuid === database.parent)
        if (!storage?.parent) throw new Error(storageResult?.error?.join?.(', ') || 'Cannot resolve awareness storage root')
        roots.add(database.uuid)
        roots.add(database.parent)
        return { storage: database.parent, database: database.uuid, arrays, roots,
            parentRoots: new Set([database.parent, storage.parent]) }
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
export async function mirrorAwareness(execute, server, request) {
    if (typeof execute !== 'function' || server?.id == null || !request.organizationId) return
    const { operation, kind, uuid, root, organizationId, path } = request
    if (!['read', 'write', 'delete'].includes(operation)) return
    const array = awarenessArray(request)
    if (!array) return
    const awareness = await resolveAwareness(execute, organizationId)
    if (!awareness) return
    if (isAwarenessResource(awareness, request)) return
    const serverId = String(server.id)
    const workerId = server.workerId ?? 1
    const identity = awarenessUuid(serverId, root, kind, uuid)
    const object = operation === 'delete' ? { uuid: identity } : {
        uuid: identity, resourceId: uuid, root, kind, path, serverId,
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
    const { organizationId, kind, root, uuid } = request
    const array = awarenessArray(request)
    if (!array || typeof server?.send !== 'function') return
    const awareness = typeof execute === 'function' ? resolvedAwareness.get(execute)?.get(organizationId) : undefined
    const payload = { execute: 'db.persistence.read', organizationId, kind, root, uuid, localOnly: true }
    if (awareness && isAwarenessResource(awareness, request)) return
    if (awareness && server.id != null) {
        try {
            const result = await execute({
                execute: 'db.object.read', organizationId, storage: 'system',
                database: 'awareness', array: { uuid: awareness.arrays[array].uuid },
                _dbAwareness: true,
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
        const identity = resolvedAwareness.get(awarenessContext.awarenessExecute)?.get(request.organizationId)
        if (identity && isAwarenessResource(identity, request)) return
        if (request._dbAwareness) return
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
