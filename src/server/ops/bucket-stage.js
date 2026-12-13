import { persistencePath } from './path.js'
import { createBucketTarget } from './bucket.js'

const missing = error => error?.code === 'ENOENT' || error?.code === 'NotFound' || error?.name === 'NotFoundError'

/** Add a delayed, multi-target Bucket stage after local Disk persistence. */
export function createPersistence(disk, options = {}) {
    const directTarget = options && typeof options === 'object' && !Array.isArray(options) &&
        (options.url || options.endpoint || options.bucket)
    const config = Array.isArray(options) || typeof options === 'function' || typeof options === 'string'
        ? { targets: Array.isArray(options) ? options : [options] }
        : directTarget ? { ...options, targets: [options] }
        : options
    const source = config.targets ?? config.targetsByOrganization ?? []
    const debounceMs = config.debounceMs ?? 2_000
    const retryMs = config.retryMs ?? 3_000
    const concurrency = config.concurrency ?? 4
    if (config.onError !== undefined && typeof config.onError !== 'function') throw new TypeError('Bucket onError must be a function')
    if (!Number.isInteger(debounceMs) || debounceMs < 0) throw new TypeError('Bucket debounceMs must be a non-negative integer')
    if (!Number.isInteger(retryMs) || retryMs < 1) throw new TypeError('Bucket retryMs must be a positive integer')
    if (!Number.isInteger(concurrency) || concurrency < 1) throw new TypeError('Bucket concurrency must be a positive integer')

    const versions = new Map()
    const pending = new Map()
    const inFlight = new Map()
    const clients = new Map()
    let sequence = 0
    let active = 0
    let timer
    let timerAt = Infinity
    let pumpScheduled = false
    let idleChange, wake

    function keyFor(request) {
        const path = persistencePath(request)
        if (request.kind === 'file' || request.kind === 'directory' || !request.path) return path
        if (typeof request.path !== 'string') throw new TypeError('Disk storage path must be a string')
        return `${request.path.replace(/\/+$/, '')}/${path}`
    }
    function nextVersion(key) {
        const version = ++sequence
        versions.set(key, version)
        return version
    }
    function targetsFor(request) {
        if (typeof source === 'function') return source(request)
        if (Array.isArray(source)) return source
        if (source && typeof source === 'object')
            return source[request.organizationId] ?? source.default ?? []
        return []
    }
    function clientFor(target) {
        const id = typeof target === 'string' ? target : target.id ?? JSON.stringify({
            url: target.url, endpoint: target.endpoint, bucket: target.bucket,
            prefix: target.prefix, region: target.region,
            forcePathStyle: target.forcePathStyle
        })
        let client = clients.get(id)
        if (!client) { client = createBucketTarget(target); clients.set(id, client) }
        return client
    }
    function notify() {
        wake?.()
        idleChange = wake = undefined
    }

    function schedule(readyAt, earlierOnly = false) {
        if (earlierOnly && timerAt <= readyAt) return
        if (timer) clearTimeout(timer)
        timerAt = readyAt
        timer = setTimeout(() => {
            timer = undefined
            timerAt = Infinity
            pump()
        }, Math.max(0, readyAt - Date.now()))
    }

    function requestPump() {
        if (pumpScheduled) return
        pumpScheduled = true
        setImmediate(() => {
            pumpScheduled = false
            pump()
        })
    }

    function onDiskComplete(request) {
        if (!request || request.bucketCache || !['write', 'delete'].includes(request.operation) ||
            !['roots', 'root', 'branch', 'leaf'].includes(request.kind)) return
        const key = keyFor(request)
        if (request.recovered && versions.has(key)) return
        const version = request.persistenceGeneration ?? nextVersion(key)
        if (version !== versions.get(key)) return
        const current = pending.get(key)
        const { data, ...resource } = request
        const readyAt = Date.now() + debounceMs
        if (current?.version === version) {
            current.request = resource
            current.readyAt = readyAt
        } else {
            pending.set(key, { key, request: resource, version, readyAt, targets: undefined, completedTargets: new Set() })
        }
        schedule(readyAt)
        notify()
    }

    async function deleted(request) {
        if (!['read', 'has'].includes(request.operation)) return false
        const key = keyFor(request)
        const item = pending.get(key) ?? inFlight.get(key)
        if (item?.version === versions.get(key) && item?.request.operation === 'delete') return true
        return !!(await disk.deleted?.(request))
    }
    async function localFirst(request) {
        let local
        try { local = await disk.execute(request) }
        catch (error) { if (!missing(error)) throw error }
        if (request.operation === 'read' && local !== undefined) return local
        if (request.operation === 'has' && local) return true
        if (request.operation === 'list' && local?.length) return local
        if (await deleted(request)) return request.operation === 'has' ? false : undefined
        if (request.localOnly) return local ?? (request.operation === 'has' ? false : request.operation === 'list' ? [] : undefined)
        if (request.operation === 'read' && typeof request.awarenessRead === 'function') {
            const value = await request.awarenessRead()
            if (value !== undefined) {
                const { awarenessRead, ...resource } = request
                await disk.execute({ ...resource, operation: 'write', data: value, bucketCache: true })
                return value
            }
        }
        const targets = await targetsFor(request)
        if (!Array.isArray(targets)) throw new TypeError('Bucket target resolver must return an array')
        if (request.operation === 'has') {
            for (const target of targets) if (await clientFor(target).has(keyFor(request))) return true
            return false
        }
        if (request.operation === 'list') {
            for (const target of targets) {
                const keys = await clientFor(target).list(keyFor(request))
                if (keys.length) return keys.filter(key => key && !key.includes('/'))
            }
            return []
        }
        for (const target of targets) {
            const value = await clientFor(target).read(keyFor(request))
            if (value === undefined) continue
            const cached = { ...request, operation: 'write', data: value, bucketCache: true }
            disk.execute(cached)
            return value
        }
        return undefined
    }

    async function dispatch(item) {
        if (item.version !== versions.get(item.key)) return
        if (!item.targets) {
            const targets = await targetsFor(item.request)
            if (!Array.isArray(targets)) throw new TypeError('Bucket target resolver must return an array')
            item.targets = targets.map(target => clientFor(target))
        }
        if (!item.targets.length) return
        let data
        if (item.request.operation === 'write') {
            data = await disk.readPersisted(item.request)
            if (data === undefined) throw new Error(`Local Disk copy missing before Bucket write: ${item.key}`)
        }
        if (item.version !== versions.get(item.key)) return
        const pendingTargets = item.targets.filter(target => !item.completedTargets.has(target.id))
        const results = await Promise.allSettled(pendingTargets.map(target => item.request.operation === 'delete'
            ? target.delete(item.key)
            : target.write(item.key, data)))
        if (item.version !== versions.get(item.key)) return
        const failed = []
        results.forEach((result, index) => {
            if (result.status === 'fulfilled') item.completedTargets.add(pendingTargets[index].id)
            else failed.push({ target: pendingTargets[index], error: result.reason })
        })
        if (failed.length) {
            for (const failure of failed) config.onError?.(failure.error, { request: item.request, target: failure.target.id })
            item.targets = failed.map(failure => failure.target)
            item.readyAt = Date.now() + retryMs
            pending.set(item.key, item)
        } else pending.delete(item.key)
    }

    function pump() {
        if (active >= concurrency) return
        const now = Date.now()
        let nextReadyAt = Infinity
        for (const [key, item] of pending) {
            if (active >= concurrency) break
            if (inFlight.has(key)) continue
            if (item.readyAt > now) {
                if (item.readyAt < nextReadyAt) nextReadyAt = item.readyAt
                continue
            }
            pending.delete(key)
            inFlight.set(key, item)
            active++
            dispatch(item).catch(error => {
                if (item.version === versions.get(key)) {
                    config.onError?.(error, { request: item.request })
                    item.readyAt = Date.now() + retryMs
                    pending.set(key, item)
                }
            }).finally(() => {
                inFlight.delete(key)
                if (!pending.has(key) && versions.get(key) === item.version) versions.delete(key)
                active--
                notify()
                if (pending.size) requestPump()
            })
        }
        if (active < concurrency && nextReadyAt !== Infinity) schedule(nextReadyAt, true)
    }

    async function execute(request = {}) {
        if (request.operation === 'read' || request.operation === 'has' || request.operation === 'list') return await localFirst(request)
        if (request.operation === 'clear') {
            versions.clear()
            pending.clear()
            notify()
            return await disk.execute(request)
        }
        const key = request.operation === 'cancel' ? keyFor(request) :
            ['write', 'delete'].includes(request.operation) ? keyFor(request) : undefined
        if (request.operation === 'cancel') {
            versions.delete(key)
            pending.delete(key)
            notify()
            return await disk.execute(request)
        }
        if (key && !request.bucketCache && ['roots', 'root', 'branch', 'leaf'].includes(request.kind) && ['write', 'delete'].includes(request.operation)) {
            const persistenceGeneration = nextVersion(key)
            pending.delete(key)
            const localRequest = { ...request, persistenceGeneration }
            notify()
            try {
                const accepted = await disk.execute(localRequest)
                if ((accepted === false || accepted?.accepted === false) && versions.get(key) === persistenceGeneration) versions.delete(key)
                return accepted
            } catch (error) {
                if (versions.get(key) === persistenceGeneration) versions.delete(key)
                throw error
            }
        }
        return await disk.execute(request)
    }

    async function idle() {
        await disk.idle?.()
        while (pending.size || inFlight.size) {
            if (!timer && pending.size) requestPump()
            idleChange ??= new Promise(resolve => { wake = resolve })
            await idleChange
        }
    }

    return {
        awarenessRead: true,
        deleted,
        initializeRoots: disk.initializeRoots,
        localIdle: disk.idle,
        queue: disk.queue,
        pendingCount: disk.pendingCount,
        pendingResource: disk.pendingResource,
        errors: disk.errors,
        bucketQueue: pending,
        execute,
        idle,
        onDiskComplete,
        get bucketStatus() {
            return { pending: pending.size, inFlight: inFlight.size, active,
                byOrganization: [...pending.values()].reduce((counts, item) => {
                    const id = item.request.organizationId ?? 'default'
                    counts[id] = (counts[id] ?? 0) + 1
                    return counts
                }, Object.create(null)) }
        }
    }
}

export default { createPersistence }
