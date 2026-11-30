// DB supplies logical identities and the configured storage scope only.
export function persistenceRequest(context, { operation, kind, uuid, primary, data }) {
    const organization = context.organizationId
    return { operation, kind, path: context.path, uuid: uuid ?? context.uuid ?? organization,
        primary: primary ?? context.uuid ?? organization ?? 'roots', data,
        ...(organization === undefined ? {} : { organization_id: organization }) }
}

export async function executePersistence(context, request) {
    try { return await context.persistence.execute(persistenceRequest(context, request)) }
    catch (error) {
        if (request.operation === 'read') return undefined
        if (request.operation === 'has') return false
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
export function submitPersistence(context, operation) {
    const request = persistenceRequest(context, operation)
    try { context.persistence.execute(request)?.catch?.(console.error) }
    catch (error) { console.error(error) }
}

export const queuedPersistence = (context, uuid = context.uuid ?? context.organizationId ?? 'roots') =>
    context.persistence.queue[uuid]?.size ?? 0
