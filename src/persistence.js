const encodeUuid = value => typeof Buffer === 'function'
    ? Buffer.from(value).toString('hex')
    : Array.from(new TextEncoder().encode(value), byte => byte.toString(16).padStart(2, '0')).join('')

// DB owns the file layout; the attached Persistence resource owns platform I/O.
export function persistenceRequest(context, { operation, kind, uuid, data }) {
    const organization = context.organizationId
    const prefix = organization === undefined ? '' : `${encodeURIComponent(organization).replaceAll('.', '%2E')}/`
    const path = kind === 'roots' ? 'config.json'
        : kind === 'config' ? `trees/${uuid ?? context.uuid}/config.json`
        : kind === 'branch' ? `branches/${uuid}.json`
        : kind === 'leaf' ? `leaves/${encodeUuid(uuid)}.json` : undefined
    if (!path) throw new Error(`Unsupported persistence kind: ${kind}`)
    return { operation, kind, path: prefix + path, uuid: uuid ?? context.uuid ?? organization,
        primary: context.uuid ?? organization ?? 'roots', data,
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
