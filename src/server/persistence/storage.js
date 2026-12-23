export function initStorage(options, { resolvePath: keyFor, physical }) {
    const pending = new Map()
    let running, failure
    const getStorages = options.getStorages ?? (async () => [])
    function schedule() {
        if (running || failure || !pending.size) return
        running = (async () => {
            for (const [key, resource] of pending) {
                const storages = await getStorages(resource)
                if (!storages.length) {
                    if (pending.get(key) === resource) pending.delete(key)
                    continue
                }
                const data = resource.operation === 'write'
                    ? await physical({ ...resource, operation: 'read', bytes: true }) : undefined
                if (pending.get(key) !== resource) continue
                const payload = data === undefined ? resource : { ...resource, data }
                for (const storage of storages) {
                    if (pending.get(key) !== resource) break
                    const result = await storage.execute(payload)
                    if (result?.accepted === false || result?.success === false)
                        throw new Error('Storage ' + resource.operation + ' failed: ' + resource.uuid)
                }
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
    async function execute(request, data) {
        const { operation } = request
        for (const storage of await getStorages(request)) {
            data = await storage.execute(request)
            if (operation === 'read' ? data != null : operation === 'has' ? data : hasListResult(data)) break
        }
        return data
    }
    return {
        publish, execute, getStorages,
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
