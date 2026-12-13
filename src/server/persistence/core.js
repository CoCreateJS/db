const fileKinds = new Set(['file', 'leaf', 'branch', 'root', 'roots'])
const operations = new Set(['read', 'write', 'delete', 'has', 'list', 'clear', 'cancel', 'harvest'])

function validateShape({ operation, kind, uuid } = {}) {
    if (!operations.has(operation)) throw new Error(`Unsupported disk operation: ${operation}`)

    const directoryOperation = operation === 'list' || operation === 'clear'
    const expectedKind = directoryOperation ? 'directory' : 'file'
    if (directoryOperation ? kind !== expectedKind : !fileKinds.has(kind)) throw new Error(`Disk ${operation} requires kind "${expectedKind}"`)
    if (!directoryOperation && kind !== 'file' && kind !== 'roots' && (typeof uuid !== 'string' || !uuid))
        throw new TypeError(`Disk ${kind} requires uuid`)
    return { directoryOperation, kind }
}

/** Validate and resolve the canonical relative persistence path. */
export function persistencePath(request) {
    const { operation, kind, uuid, organizationId, primary, path } = request
    const { directoryOperation } = validateShape(request)
    if (operation === 'clear') return undefined
    if (directoryOperation || kind === 'file') return relativePath(path, operation === 'list')
    const organization = organizationId === undefined ? '' : `${encodeComponent(organizationId)}/`
    if (kind === 'roots') return `${organization}roots.json`
    if (typeof primary !== 'string' || !primary) throw new TypeError('Disk root, branch and leaf requests require primary')
    const owner = `${organization}${encodeComponent(primary)}/`
    if (kind === 'root') {
        if (uuid !== primary) throw new Error('Root uuid must equal primary')
        return `${owner}root.json`
    }
    if (kind === 'branch' && uuid === primary) throw new Error('Use root kind for the primary resource')
    const id = kind === 'leaf' ? encodeUuid(uuid) : encodeComponent(uuid)
    return `${owner}${kind}/${id}.json`
}

const encodeComponent = value => encodeURIComponent(value).replaceAll('.', '%2E')
const encodeUuid = value => typeof Buffer === 'function' ? Buffer.from(value).toString('hex') : Array.from(new TextEncoder().encode(value), byte => byte.toString(16).padStart(2, '0')).join('')

/** Validate the shared relative-path contract without allocating path segments. */
export function relativePath(value, allowEmpty = false) {
    if (allowEmpty && value === undefined) return ''
    if (typeof value !== 'string' || !value || /^[\\/]/.test(value) || /^[A-Za-z]:[\\/]/.test(value)) throw new Error('Disk path must be a non-empty relative path')
    if (value.includes('\\') || /(^|\/)\.{1,2}(?:\/|$)/.test(value)) throw new Error('Disk path must stay inside its configured directory')
    return value
}

/** Split a validated relative path for APIs that accept path components. */
export function pathSegments(value) { return relativePath(value).split('/').filter(Boolean) }

export const isMissingDiskError = error => error?.code === 'ENOENT' || error?.name === 'NotFoundError'

/** Adapter-owned write queue. Mutations return after insertion, never after I/O. */
export function createStorage(access, { concurrency = 16, onError = console.error, resolvePath = persistencePath, logs, resolveResident } = {}) {
    if (!Number.isInteger(concurrency) || concurrency < 1) throw new TypeError('Disk concurrency must be a positive integer')
    const queue = new Map(), pending = new Map(), running = new Map()
    const leaves = new Map(), materializations = new Map(), materializing = new Set(), logFailures = new Map(), harvesting = new Map(), changes = new Set()
    const errors = new Map(), readers = new Map(), waiters = new Set(), afterClear = new Map()
    let active = 0, activePriority = 0, scheduled = false, clearing
    const defer = globalThis.setImmediate ?? (callback => setTimeout(callback, 0))
    const latest = path => queue.get(path)
    const changed = path => { const reader = readers.get(path); if (reader) reader.version++ }

    const counts = new Map()
    const groupKey = request => resolvePath({ ...request, operation: 'read', kind: 'root', uuid: request.primary })
    const scope = request => request.primary === undefined || request.kind === 'file' || request.kind === 'directory'
        ? undefined : groupKey(request)
    function adjust(key, delta) {
        if (key === undefined) return
        const count = (counts.get(key) ?? 0) + delta
        if (count) counts.set(key, count)
        else counts.delete(key)
    }
    function publish(job) {
        const previous = queue.get(job.path)
        if (!previous || previous.scope !== job.scope) {
            if (previous) adjust(previous.scope, -1)
            adjust(job.scope, 1)
        }
        queue.set(job.path, job)
    }
    function release(job) {
        if (latest(job.path) !== job) return
        if (job.state === 'failed') return
        const next = afterClear.get(job.path) ?? pending.get(job.path) ?? leaves.get(job.path) ?? running.get(job.path)
        if (next) publish(next)
        else {
            adjust(job.scope, -1)
            queue.delete(job.path)
        }
    }
    const pendingCount = request => counts.get(scope(request)) ?? 0
    const queued = path => pending.get(path) ?? leaves.get(path)
    const wait = () => new Promise(resolve => changes.add(resolve))
    function notify() { for (const resolve of changes) resolve(); changes.clear() }
    function settled() {
        notify()
        if (pending.size || leaves.size || materializations.size || harvesting.size || active) return
        for (const waiter of waiters) errors.size ? waiter.reject(errors.values().next().value) : waiter.resolve()
        waiters.clear()
    }
    // Used by adapter idle and clear. CRUD never waits for this drain.
    function drain() {
        if (!pending.size && !leaves.size && !materializations.size && !harvesting.size && !active) return errors.size ? Promise.reject(errors.values().next().value) : Promise.resolve()
        return new Promise((resolve, reject) => waiters.add({ resolve, reject }))
    }
    function idle() { return clearing ? clearing.then(idle) : drain() }
    function schedule() {
        if (scheduled) return
        scheduled = true
        defer(() => { scheduled = false; pump() })
    }
    const ready = request => request.revision === undefined || request.data !== undefined ||
        resolveResident?.({ ...request, readiness: true }) !== false
    function resolveData(request, reading = false) {
        if (request.operation !== 'write') return undefined
        if (request.data !== undefined) {
            delete request.revision
            return request.data
        }
        if (!reading && request.revision !== undefined) {
            const confirmed = resolveResident?.({ ...request, confirmed: true })
            if (confirmed !== undefined) return confirmed
        }
        if (!reading && request.kind === 'leaf' && request.revision !== undefined)
            return resolveLoggedData(request)
        const data = resolveResident?.(request)
        if (data !== undefined) delete request.revision
        if (data !== undefined) return data
        return resolveLoggedData(request)
    }
    async function resolveLoggedData(request) {
        const data = await logs?.resolve(request)
        if (data === undefined) throw new Error(`Missing pending resource: ${resolvePath(request)}`)
        return data
    }
    function write(job) {
        // Resolution may invalidate certification, never the scheduling descriptor.
        const request = { ...job.request }
        if (!ready(request)) throw new Error('Resource revision superseded before persistence')
        const persist = request => logs ? logs.write(request, job.path) : access(request, job.path)
        if (request.operation !== 'write') return persist(request)
        const data = resolveData(request)
        return data instanceof Promise
            ? data.then(data => persist({ ...request, data }))
            : persist({ ...request, data })
    }
    function start(job, source) {
        const { path } = job
        source.delete(path)
        job.state = 'running'
        running.set(path, job)
        active++
        if (job.request.kind !== 'leaf') activePriority++
        let result
        try { result = Promise.resolve(write(job)) } catch (error) { result = Promise.reject(error) }
        result.then(() => {
            running.delete(path)
            release(job)
        }, error => {
            running.delete(path)
            if (latest(path) === job) { job.state = 'failed'; errors.set(path, error) }
            release(job)
            onError(error, job.request)
        }).finally(() => { active--; if (job.request.kind !== 'leaf') activePriority--; settled(); schedule() })
    }
    function pump() {
        for (const [path, job] of pending) {
            if (active === concurrency) break
            if (!running.has(path)) start(job, pending)
        }
        // Finish in-flight leaves, but start no new leaves while priority work exists.
        if (pending.size || activePriority) return
        for (const [key, request] of materializations) {
            if (active === concurrency) break
            if (materializing.has(key)) continue
            materializing.add(key)
            const slots = concurrency - active
            active += slots
            logs.materialize(request, slots).then(done => {
                if (done) materializations.delete(key)
            }, error => {
                materializations.delete(key)
                logFailures.set(key, request)
                errors.set(`log:${key}`, error)
                for (const [path, job] of leaves) if (job.logKey === key) {
                    leaves.delete(path); job.state = 'failed'; errors.set(path, error)
                }
                onError(error, request)
            }).finally(() => { materializing.delete(key); active -= slots; settled(); schedule() })
        }
        for (const [path, job] of leaves) {
            if (active === concurrency) break
            const key = job.logKey
            if (!running.has(path) && !harvesting.has(key) && !materializations.has(key) && !logFailures.has(key) && ready(job.request)) start(job, leaves)
        }
    }
    async function harvest(request) {
        if (!logs) return
        const key = groupKey(request)
        if (harvesting.has(key)) return await harvesting.get(key)
        const matches = job => job.scope === key
        const priority = job => job.request.kind !== 'leaf' && (matches(job) ||
            job.request.kind === 'roots' && job.request.organizationId === request.organizationId && job.request.path === request.path)
        const task = Promise.resolve().then(async () => {
            // Existing log materialization and leaf writes finish before taking a snapshot.
            const busy = () => {
                if (materializations.has(key) || materializing.has(key)) return true
                for (const job of running.values()) if (matches(job) || priority(job)) return true
                for (const job of pending.values()) if (priority(job)) return true
                return false
            }
            while (busy() || active === concurrency) await wait()
            if (logFailures.has(key)) throw errors.get(`log:${key}`)
            for (const job of queue.values()) if (job.state === 'failed' && priority(job)) throw errors.get(job.path)
            const jobs = []
            for (const job of leaves.values()) {
                if (matches(job)) jobs.push(job)
            }
            for (const job of queue.values()) {
                if (job.state === 'failed' && job.request.kind === 'leaf' && matches(job)) jobs.push(job)
            }
            if (!jobs.length) return
            if (jobs.some(job => !ready(job.request))) throw new Error('Resource revision superseded before harvest')
            for (const job of jobs) {
                leaves.delete(job.path); errors.delete(job.path)
                job.state = 'running'
                running.set(job.path, job)
            }
            active++; activePriority++
            const superseded = new Error('Resource revision superseded during harvest')
            try { await logs.save(request, jobs, resource => {
                if (!ready(resource)) throw superseded
                return resolveData(resource)
            }) }
            catch (error) {
                for (const job of jobs) if (latest(job.path) === job) {
                    if (error === superseded) { job.state = 'pending'; leaves.set(job.path, job) }
                    else { job.state = 'failed'; errors.set(job.path, error) }
                }
                throw error
            } finally {
                active--; activePriority--
                for (const job of jobs) { running.delete(job.path); release(job) }
            }
            materializations.set(key, request)
        }).finally(() => { harvesting.delete(key); settled(); schedule() })
        harvesting.set(key, task)
        return await task
    }
    async function read(request, path) {
        let reader = readers.get(path)
        if (!reader) readers.set(path, reader = { version: 0, count: 0 })
        reader.count++
        try {
            for (;;) {
                if (clearing) await clearing
                const queued = latest(path)?.request
                if (queued) {
                    if (request.operation === 'has') return queued.operation !== 'delete'
                    if (queued.operation === 'delete') return undefined
                    const version = reader.version
                    const data = await resolveData({ ...queued }, true)
                    if (version !== reader.version) continue
                    if (typeof data === 'string') return request.bytes ? new TextEncoder().encode(data) : data
                    if (ArrayBuffer.isView(data) || data instanceof ArrayBuffer)
                        return request.bytes ? data : new TextDecoder('utf-8', { ignoreBOM: true }).decode(data)
                    // Streams/Blobs are owned by the writer, not consumed twice.
                    await idle()
                    continue
                }
                const version = reader.version
                let value, error
                try { value = await (logs ? logs.read(request, path) : access(request, path)) } catch (cause) { error = cause }
                // A write/delete may have been accepted AND completed during the read.
                if (version !== reader.version) continue
                if (error) throw error
                if (logs && request.kind === 'leaf') {
                    const key = groupKey(request)
                    if (await logs.recover(request) && !materializations.has(key) && !logFailures.has(key)) {
                        materializations.set(key, request); schedule()
                    }
                }
                if (version !== reader.version) continue
                return value
            }
        } finally { if (!--reader.count) readers.delete(path) }
    }
    function execute(request = {}) {
        const path = resolvePath(request)
        if (request.operation === 'harvest') return clearing ? clearing.then(() => harvest(request)) : harvest(request)
        if (request.operation === 'clear') {
            if (clearing) return clearing.then(() => execute(request))
            for (const reader of readers.values()) reader.version++
            clearing = Promise.resolve().then(async () => { await drain(); const result = await access(request, path); logs?.clear(); return result }).finally(() => {
                clearing = undefined
                for (const [path, job] of afterClear) {
                    job.state = 'pending'
                    ;(job.request.kind === 'leaf' ? leaves : pending).set(path, job)
                }
                afterClear.clear()
                schedule()
            })
            return clearing
        }
        if (request.operation === 'read' || request.operation === 'has') return read(request, path)
        if (request.operation === 'cancel') {
            const job = afterClear.get(path) ?? queued(path) ?? (latest(path)?.state === 'failed' ? latest(path) : undefined)
            afterClear.delete(path); pending.delete(path); leaves.delete(path); errors.delete(path)
            if (job) job.state = 'cancelled'
            changed(path)
            if (job) release(job)
            settled()
            return { cancelled: !!job, inFlight: running.has(path) }
        }
        if (request.operation !== 'write' && request.operation !== 'delete') return access(request, path)
        const target = clearing ? afterClear : request.kind === 'leaf' ? leaves : pending
        const previous = target.get(path) ?? (latest(path)?.state === 'failed' ? latest(path) : undefined)
        const superseded = !!previous
        errors.delete(path)
        // Leaf scheduling and harvesting share the scoped log address resolved at handoff.
        const resourceScope = scope(request)
        const logKey = logs && request.kind === 'leaf' ? resourceScope : undefined
        const job = { request, path, scope: resourceScope, logKey, state: clearing ? 'deferred' : 'pending' }
        target.set(path, job)
        if (logs && request.kind === 'leaf' && logFailures.has(logKey)) {
            materializations.set(logKey, request)
            logFailures.delete(logKey)
            errors.delete(`log:${logKey}`)
        }
        changed(path)
        publish(job)
        schedule()
        return { accepted: true, superseded }
    }
    return { execute, queue, errors, idle, pendingCount, async recover(request) {
        const key = groupKey(request)
        if (await logs?.recover(request) && !materializations.has(key) && !logFailures.has(key)) {
            materializations.set(key, request)
            schedule()
        }
    }, async deleted(request) {
        const job = latest(resolvePath(request))
        return job ? job.request.operation === 'delete' : !!(await logs?.deleted(request))
    }, pendingResource: request => latest(resolvePath(request))?.request }
}
