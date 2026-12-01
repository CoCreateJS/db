/** Initialize the local adapter for the current runtime. */
export async function initPersistence(options) {
    const { init } = await import('#db-persistence')
    return init(options)
}

// DB supplies logical identities and the configured storage scope only.
export function persistenceRequest(context, { operation, kind, uuid, primary, data }, path = context.path) {
    const organization = context.organizationId ?? context.uuid
    return { operation, kind, path, uuid: uuid ?? context.uuid ?? organization,
        primary: primary ?? context.uuid ?? organization ?? 'roots', data,
        ...(organization === undefined ? {} : { organization_id: organization }) }
}

const resourceOf = (context, resource) => resource ?? context.persistence

export async function executePersistence(context, request, resource, path) {
    try { return await resourceOf(context, resource).execute(persistenceRequest(context, request, path)) }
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
    const request = persistenceRequest(context, operation, path)
    try { resourceOf(context, resource).execute(request)?.catch?.(console.error) }
    catch (error) { console.error(error) }
}

export const queuedPersistence = (context, uuid = context.uuid ?? context.organizationId ?? 'roots') =>
    resourceOf(context).queue[uuid]?.size ?? 0
