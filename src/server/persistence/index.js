import { initDisk, isMissingDiskError } from './disk.js'
export { persistencePath, relativePath, pathSegments, isMissingDiskError } from './disk.js'

import { initStorage } from './storage.js'
import { initAwareness } from './awareness.js'
export { resolveAwareness, mirrorAwareness } from './awareness.js'

export async function init(options = {}) {
    const awareness = initAwareness(options)
    const { notify } = awareness
    const disk = await initDisk(options, request => { storage.publish(request); notify(request) })
    const storage = initStorage(options, disk)
    let clearing
    async function execute(request) {
        const { operation } = request
        if (operation === 'clear') {
            if (clearing) await clearing
            clearing = (async () => {
                await idle()
                storage.clear()
                return await disk.execute(request)
            })()
            try { return await clearing } finally { clearing = undefined }
        }
        if (clearing) await clearing
        if (['write', 'delete', 'invalidate'].includes(operation)) {
            storage.invalidate(request)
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
        if (request.localOnly || await disk.deleted(request) || storage.deleted(request))
            return operation === 'has' ? false : operation === 'list' ? [] : undefined
        if (operation === 'read' && !request._dbAwareness) data = await awareness.acquire(request)
        if (data === undefined || operation !== 'read') {
            data = await storage.execute(request, data)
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
            await storage.idle()
            if (await awareness.idle()) continue
            if (storage.failure) throw storage.failure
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
