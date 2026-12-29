const awarenessKinds = ['sprout', 'leaf']
const awarenessArray = ({ kind }) => awarenessKinds.includes(kind) ? 'objects' : undefined

const awarenessAddress = Object.freeze({ storage: 'system', database: 'awareness' })
const addressKeys = ['storage', 'database', 'array', 'object']
const participantKeys = ['clusterId', 'serverId', 'workerId', 'clientId']

export function resourceAddress({ kind, uuid, seeds }) {
    const address = Object.fromEntries(addressKeys.slice(0, 3)
        .filter(key => seeds?.[key] !== undefined)
        .map(key => [key, seeds[key]]))
    if (kind === 'leaf') address.object = uuid
    return address
}

export function exactAddress(address) {
    return Object.fromEntries(addressKeys.map(key => [key,
        Object.hasOwn(address, key) ? address[key] : { $exists: false }
    ]))
}

function exactParticipant(participant) {
    return Object.fromEntries(participantKeys.map(key => [key,
        Object.hasOwn(participant, key) ? participant[key] : { $exists: false }
    ]))
}

function participantIdentity(server) {
    return {
        serverId: String(server.id),
        ...(server.clusterId == null ? {} : { clusterId: server.clusterId }),
        ...(server.workerId == null ? {} : { workerId: server.workerId })
    }
}

function identityValues(keys, values) {
    return keys.map(key => Object.hasOwn(values, key)
        ? [key, true, typeof values[key], values[key]]
        : [key, false])
}

function registrationKey(organizationId, address, participant) {
    return JSON.stringify([organizationId,
        identityValues(addressKeys, address),
        identityValues(participantKeys, participant)
    ])
}

export async function registerAwareness(execute, {
    organizationId, address, participant, operation = 'upsert'
}, { send, separator = ', ', errorMessage = 'Awareness CRUD failed' } = {}) {
    if (typeof execute !== 'function' || !organizationId) return
    if (!['upsert', 'delete'].includes(operation)) throw new Error(`Unsupported Awareness operation: ${operation}`)
    const resourceAddress = address ?? {}
    const query = {
        ...(address === undefined ? {} : exactAddress(resourceAddress)),
        ...exactParticipant(participant)
    }
    const result = await execute({
        execute: operation === 'delete' ? 'db.object.delete' : 'db.object.update',
        organizationId, ...awarenessAddress,
        array: 'objects',
        filter: { query, limit: 0 },
        ...(operation === 'delete' ? {} : {
            awaitIndex: true,
            upsert: true,
            object: { ...resourceAddress, ...participant }
        })
    }, send === undefined ? undefined : { send })
    if (!result?.success) throw new Error(result?.error?.join?.(separator) || errorMessage)
    return result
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
    const participant = participantIdentity(server)
    return registerAwareness(execute, {
        organizationId, address, participant,
        operation: operation === 'delete' ? 'delete' : 'upsert'
    })
}

// Discover peers through ordinary CRUD without resolving a separate identity registry.
async function acquireAwareness(context, request) {
    const server = context.awarenessServer
    const { organizationId, kind, seed, uuid, seeds, path, key } = request
    const array = awarenessArray(request)
    if (!array || typeof server?.send !== 'function' || typeof server.send.getAwareness !== 'function') return
    const payload = { organizationId, ...resourceAddress(request) }
    const resourcePayload = { execute: 'db.persistence.read', organizationId, kind, seed, uuid,
        ...(seeds === undefined ? {} : { seeds }),
        ...(path === undefined ? {} : { path }),
        ...(key === undefined ? {} : { key }),
        localOnly: true }
    if (!isSharedHierarchyRead(request) && !isAwarenessResource(request) && server.id != null) {
        try {
            const locations = await server.send.getAwareness(payload)
            for (const location of locations) {
                if (location.serverId == null || String(location.serverId) === String(server.id)) continue
                try {
                    const response = await server.send({
                        ...resourcePayload, server: location.serverId,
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
            const response = await server.send({ ...resourcePayload, host: server.host })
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
        const key = ['read', 'write', 'delete'].includes(request.operation) &&
            (request.operation !== 'delete' || isAwarenessSprout(request)) &&
            awarenessArray(request) && request.organizationId && awarenessContext.awarenessServer?.id != null
            ? registrationKey(request.organizationId, resourceAddress(request),
                participantIdentity(awarenessContext.awarenessServer))
            : undefined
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
