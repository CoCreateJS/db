import { initDisk, isMissingDiskError } from './disk.js'
export { persistencePath, relativePath, pathSegments, isMissingDiskError } from './disk.js'

import { exportResources } from './export.js'
import { importResources } from './import.js'
import { syncResources } from './sync.js'
import { hasListResult, initStorage } from './storage.js'
import { initAwareness } from './awareness.js'
export { dbAwareness } from './awareness.js'

export async function init(options = {}) {
    const awareness = initAwareness(options)
    const { notify } = awareness
    const disk = await initDisk(options, request => {
        if (request.binaryDeletes === undefined) { storage.publish(request); notify(request); return }
        const { binaryDeletes, ...resource } = request
        storage.publish(resource)
        notify(resource)
    })
    const storage = initStorage(options, disk)
    async function* destinations(request) {
        const { storage: selector, server } = request
        if (selector !== undefined) {
            for (const destination of await storage.getStorages(request)) yield destination
        }
        if (server !== undefined) {
            if (typeof options.server?.send !== 'function') throw new Error('Server transport unavailable')
            for (const target of Array.isArray(server) ? server : [server]) {
                yield {
                    async execute({ operation, ...resource }) {
                        const response = await options.server.send({
                            ...resource, execute: 'db.persistence.' + operation, server: target
                        })
                        if (response?.success !== true) throw new Error('Remote persistence ' + operation + ' failed')
                        return response.data
                    }
                }
            }
        }
    }
    async function transfer(request) {
        let count = 0, selected = false
        for await (const destination of destinations(request)) {
            if (!selected && request.operation !== 'sync') await idle()
            selected = true
            if (request.operation === 'export') {
                const result = await exportResources(request, {
                    list: resource => disk.list({ ...resource, path: request.path }),
                    execute: resource => disk.execute({ ...resource, path: request.path }),
                    async write(resource) {
                        const result = await destination.execute(resource)
                        if (result?.accepted === false || result?.success === false)
                            throw new Error('Export write failed: ' + resource.uuid)
                    }
                })
                count += result.count
            } else if (request.operation === 'sync') {
                const result = await syncResources(request, {
                    list: resource => disk.list({ ...resource, path: request.path }),
                    listExternal: resource => destination.execute({ ...resource, localOnly: true }),
                    execute: resource => disk.execute({ ...resource, path: request.path }),
                    read: resource => destination.execute(resource),
                    write: resource => destination.execute(resource),
                    writeLocal: resource => execute({ ...resource, path: request.path, bucketCache: true })
                })
                count += result.count
            } else {
                const result = await importResources(request, {
                    list: resource => destination.execute(resource),
                    read: resource => destination.execute(resource),
                    execute: resource => execute({ ...resource, path: request.path, bucketCache: true })
                })
                await idle()
                count += result.count
            }
        }
        if (!selected) throw new Error('No persistence transfer destination or source selected')
        return { count }
    }
    let clearing
    async function execute(request) {
        const { structured, ...resource } = request
        const source = await executeRaw(resource)
        return structured && resource.operation === 'read' ? parseResource(source) : source
    }
    async function executeRaw(request) {
        const { operation } = request
        if (operation === 'clear') {
            if (clearing) await clearing
            // Awareness may perform ordinary persistence requests while draining.
            // Do not install the clear barrier until those requests have completed.
            await idle()
            if (clearing) await clearing
            clearing = disk.execute(request)
            try { return await clearing } finally { clearing = undefined }
        }
        if (clearing) await clearing
        if (operation === 'import' || operation === 'export' || operation === 'sync') return transfer(request)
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
        const found = operation === 'read' ? data !== undefined : operation === 'has' ? data : hasListResult(data)
        if (found) {
            if (operation === 'read') notify(request)
            return data
        }
        if (request.localOnly || (operation !== 'list' && (await disk.deleted(request) || storage.deleted(request))))
            return operation === 'has' ? false : operation === 'list' ? [] : undefined
        if (operation === 'read') data = await awareness.acquire(request)
        if (data === undefined || operation !== 'read') data = await storage.execute(request, data)
        if (operation === 'read' && data !== undefined) {
            if (storage.deleted(request)) return undefined
            // A ranged provider result is only a subsection of the resource and
            // must not be cached as the complete canonical binary resource.
            if (request.position !== undefined || request.length !== undefined) return data
            const cached = await disk.execute({ ...request, operation: 'write', data,
                bucketCache: true, onlyIfMissing: true })
            if (cached.accepted === false) return data
            if (!cached.cached) return cached.deleted ? undefined : cached.data
        }
        return data ?? (operation === 'has' ? false : operation === 'list' ? [] : undefined)
    }
    function parseResource(source) {
        if (source == null) return undefined
        if (typeof source !== 'string' && !ArrayBuffer.isView(source) && !(source instanceof ArrayBuffer))
            return source
        const data = typeof source === 'string' ? source : (Buffer.isBuffer(source) ? source : Buffer.from(source)).toString()
        if (!data.trim()) return undefined
        const resource = JSON.parse(data)
        if (resource != null) resource.bytes = typeof source === 'string' ? Buffer.byteLength(source) : source.byteLength
        return resource ?? undefined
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
    return { execute, idle, storage: storage.storage }
}
export const emptyPersistence = Object.freeze({
    execute(request) {
        if (request.operation === 'read') return undefined
        if (request.operation === 'has') return false
        if (request.operation === 'list') return []
        return request
    },
    async idle() {}
})
