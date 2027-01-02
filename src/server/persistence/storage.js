export function initStorage(options, { resolvePath: keyFor, physical }) {
    const pending = new Map()
    let running, failure
    const getStorages = options.getStorages ?? (async () => [])
    const storage = { execute: undefined }
    const executeStorage = request => {
        const execute = storage.execute
        if (typeof execute === 'function') return execute.call(storage, request)
        return executeDestinations(request)
    }
    async function executeDestinations(request) {
        let data
        for (const destination of await getStorages(request)) {
            data = await destination.execute(request)
            if (request.operation === 'read' ? data != null : request.operation === 'has' ? data : hasListResult(data)) break
        }
        return data
    }
    function schedule() {
        if (running || failure || !pending.size) return
        running = (async () => {
            for (const [key, resource] of pending) {
                if (typeof storage.execute !== 'function') {
                    const destinations = await getStorages(resource)
                    if (!destinations.length) {
                        if (pending.get(key) === resource) pending.delete(key)
                        continue
                    }
                    const data = resource.operation === 'write'
                        ? await physical({ ...resource, operation: 'read', bytes: true }) : undefined
                    if (pending.get(key) !== resource) continue
                    const payload = data === undefined ? resource : { ...resource, data }
                    for (const destination of destinations) {
                        if (pending.get(key) !== resource) break
                        const result = await destination.execute(payload)
                        if (result?.accepted === false || result?.success === false)
                            throw new Error('Storage ' + resource.operation + ' failed: ' + resource.uuid)
                    }
                    if (pending.get(key) === resource) pending.delete(key)
                    continue
                }
                const data = resource.operation === 'write'
                    ? await physical({ ...resource, operation: 'read', bytes: true }) : undefined
                if (pending.get(key) !== resource) continue
                const payload = data === undefined ? resource : { ...resource, data }
                if (pending.get(key) !== resource) continue
                const result = await executeStorage(payload)
                if (result?.accepted === false || result?.success === false)
                    throw new Error('Storage ' + resource.operation + ' failed: ' + resource.uuid)
                if (pending.get(key) === resource) pending.delete(key)
            }
        })().catch(error => { failure = error; (options.onError ?? console.error)(error) })
            .finally(() => { running = undefined; schedule() })
    }
    function publish(request) {
        if (request.bucketCache || request.serverId !== undefined || request.workerId !== undefined || !['sprouts', 'sprout', 'branch', 'root', 'leaf'].includes(request.kind)) return
        const { data, ...resource } = request
        pending.set(keyFor(resource), resource)
        schedule()
    }
    async function execute(request) { return executeStorage(request) }
    return {
        publish, execute, storage, getStorages,
        invalidate: request => pending.delete(keyFor(request)),
        deleted: request => pending.get(keyFor(request))?.operation === 'delete',
        async idle() { while (running) await running },
        get failure() { return failure }
    }
}

export function hasListResult(data) {
    return Array.isArray(data) ? data.length > 0 :
        Array.isArray(data?.items) && (data.items.length > 0 || data.nextCursor != null)
}
