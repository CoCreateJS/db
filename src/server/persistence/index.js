import { initDisk, isMissingDiskError } from './disk.js'
export { persistencePath, relativePath, pathSegments, isMissingDiskError } from './disk.js'

import { initAwareness } from './awareness.js'
export { resolveAwareness, mirrorAwareness } from './awareness.js'

export async function init(options = {}) {
    const awareness = initAwareness(options)
    const { notify } = awareness
    const disk = await initDisk(options, request => { publish(request); notify(request) })
    const { resolvePath, physical } = disk
    const external = new Map()
    let running, failure, clearing
    const keyFor = resolvePath
    const getTargets = options.getTargets ?? (async payload => [])
    function scheduleExternal() {
        if (running || failure || !external.size) return
        running = (async () => {
            for (const [key, resource] of external) {
                const destinations = await getTargets(resource)
                if (!destinations.length) {
                    if (external.get(key) === resource) external.delete(key)
                    continue
                }
                const data = resource.operation === 'write'
                    ? await physical({ ...resource, operation: 'read', bytes: true }) : undefined
                if (external.get(key) !== resource) continue
                const payload = data === undefined ? resource : { ...resource, data }
                for (const target of destinations) {
                    if (external.get(key) !== resource) break
                    await target.execute(payload)
                }
                if (external.get(key) === resource) external.delete(key)
            }
        })().catch(error => { failure = error; (options.onError ?? console.error)(error) })
            .finally(() => { running = undefined; scheduleExternal() })
    }
    function publish(request) {
        if (request.bucketCache || request.serverId !== undefined || request.workerId !== undefined || !['roots', 'root', 'branch', 'leaf'].includes(request.kind)) return
        const { data, ...resource } = request
        external.set(keyFor(resource), resource)
        scheduleExternal()
    }
    async function execute(request) {
        const { operation } = request
        if (operation === 'clear') {
            if (clearing) await clearing
            clearing = (async () => {
                await idle()
                external.clear()
                return await disk.execute(request)
            })()
            try { return await clearing } finally { clearing = undefined }
        }
        if (clearing) await clearing
        if (['write', 'delete', 'invalidate'].includes(operation)) {
            external.delete(keyFor(request))
            if (operation !== 'invalidate' && request.serverId === undefined && request.workerId !== undefined)
                return disk.execute({ ...request, operation: 'invalidate' })
            return disk.execute(request)
        }
        let data
        try { data = await disk.execute(request) }
        catch (error) { if (!isMissingDiskError(error)) throw error }
        if (!['read', 'has', 'list'].includes(operation)) return data
        if (operation === 'read' ? data !== undefined : operation === 'has' ? data : data?.length) {
            if (operation === 'read') notify(request)
            return data
        }
        if (request.localOnly || await disk.deleted(request) || external.get(keyFor(request))?.operation === 'delete')
            return operation === 'has' ? false : operation === 'list' ? [] : undefined
        if (operation === 'read' && !request._dbAwareness) data = await awareness.acquire(request)
        if (data === undefined || operation !== 'read') {
            for (const target of await getTargets(request)) {
                data = await target.execute(request)
                if (operation === 'read' ? data !== undefined : operation === 'has' ? data : data?.length) break
            }
        }
        if (operation === 'read' && data !== undefined) {
            const latest = await disk.execute(request)
            if (latest !== undefined || await disk.deleted(request)) return latest
            const cached = await disk.execute({ ...request, operation: 'write', data,
                bucketCache: true, onlyIfMissing: true })
            if (!cached.cached) return cached.deleted ? undefined : cached.data
        }
        return data ?? (operation === 'has' ? false : operation === 'list' ? [] : undefined)
    }
    async function idle() {
        for (;;) {
            await disk.idle()
            while (running) await running
            if (await awareness.idle()) continue
            if (failure) throw failure
            return
        }
    }
    await disk.recover()
    await disk.idle()
    return { execute, async close() { awareness.close(); await idle() } }
}
export const emptyPersistence = Object.freeze({
    execute(request) {
        if (request.operation === 'read') return undefined
        if (request.operation === 'has') return false
        if (request.operation === 'list') return []
        return request
    },
    async close() {}
})
