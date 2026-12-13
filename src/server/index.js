import { emptyPersistence, initPersistence } from './persistence/index.js'
import planner from './trees/planner.js'
import { Trees } from './trees/index.js'
import { createConfiguration, defaultConfiguration } from './configuration.js'
import { databaseRuntimes } from './context.js'

export { Tree } from './trees/tree/index.js'

const requestPrefix = 'db.'
const requestEvent = "$startsWith('db.')"

const modes = new Set(['adaptive', 'disk-first', 'disk-cache'])
const isNode = typeof globalThis.process?.versions?.node === 'string'
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const matchesHostname = (name, host) => typeof name === 'string' && typeof host === 'string' &&
    name.toLowerCase() === host.toLowerCase()
async function readAvailableMemory() {
    if (!isNode) return undefined
    try {
        const [{ totalmem, freemem, platform }, { readFile }] = await Promise.all([
            import('node:os'), import('node:fs/promises')
        ])
        const total = totalmem()
        let available = freemem()
        if (platform() === 'linux') {
            const match = (await readFile('/proc/meminfo', 'utf8')).match(/^MemAvailable:\s+(\d+)/m)
            if (match) available = Number(match[1]) * 1024
        }
        return { total, available }
    } catch { return undefined }
}
const capacityError = (usedPercent, thresholdPercent) => Object.assign(new Error('Memory capacity exceeded'), {
    code: 'DB_CAPACITY_EXCEEDED', retryable: true,
    capacity: { usedPercent, thresholdPercent }
})

/** Compose a local Tree engine with one replaceable persistence resource. */
async function createRuntime(server = {}, options = {}) {
    const memoryBaseline = options.memoryBaselineBytes === undefined ? await readAvailableMemory() :
        { total: undefined, available: options.memoryBaselineBytes }
    const config = createConfiguration({ ...options.config,
        ...(options.roots === undefined ? {} : { roots: options.roots }) })
    const path = config.persistencePath
    const configured = options.persistence ?? (config.persistence === false ? false : server.persistence)
    let db
    let persistence = configured === false ? undefined : configured
    if (!persistence && configured !== false) {
        persistence = await initPersistence({
            directory: path,
            concurrency: options.concurrency ?? config.concurrency,
            onError: options.onError,
            resolveResident: request => db?.trees.residentResource(request),
            bucket: options.bucket ?? options.buckets ?? options.bucketTargets
        })
    }
    const mode = options.mode ?? config.mode ?? (isNode || !persistence ? 'adaptive' : 'disk-first')
    if (!modes.has(mode)) throw new Error(`Unsupported database mode: ${mode}`)
    if (persistence && (typeof persistence.execute !== 'function' || !(persistence.queue instanceof Map) || typeof persistence.pendingCount !== 'function' || typeof persistence.pendingResource !== 'function'))
        throw new TypeError('Persistence must expose execute(request), a queue Map, pendingCount(request) and pendingResource(request)')
    if (!persistence && mode !== 'adaptive') throw new Error(`${mode} mode requires persistence`)
    if (mode === 'disk-cache') {
        await persistence.execute({ operation: 'clear', kind: 'directory' })
    }
    db = new DB({ ...options, config, server, mode, persistence, memoryBaseline, path })
    if (mode === 'disk-first') db.setDiskFirst(true)
    return db
}

async function init(server = {}, options = {}) {
    const config = options.config ?? server.config?.get('db')
    const runtime = await createRuntime(server, { ...options, config })
    if (server.organizationId) await runtime.initializeLocalOrganization()
    runtime.listen()
    const db = {
        get config() { return runtime.config },
        get availableMemory() { return runtime.memory.availableMemory },
        organizations: runtime.organizations,
        getOrganizationId: runtime.getOrganizationId.bind(runtime),
        async getOrganization(selector) {
            try { return await runtime.organizations.get(selector) }
            catch (error) { return { serverOrganization: false, error: error.message } }
        },
        get persistence() { return runtime.persistence },
        set persistence(resource) { runtime.persistence = resource },
        execute: runtime.execute.bind(runtime),
        close: runtime.close.bind(runtime)
    }
    databaseRuntimes.set(db, runtime)
    return db
}

class DB {
    #server
    #telemetryListener
    #requestListener
    #persistence
    #treeOptions
    #timestamps = new Map()
    #hosts = new Map()
    #platformOrganizationUuid
    #closing = false
    #activeSends = 0
    #drainSends
    #closePromise

    constructor(options) {
        const { server, persistence, config, mode } = options
        const plan = options.planner ?? planner
        if (typeof plan !== 'function') throw new TypeError('planner must be a function')
        if (options.execute !== undefined && typeof options.execute !== 'function') throw new TypeError('execute must be a function')
        const configuredMemory = options.memory ?? config.memory ?? {}
        if (!isRecord(configuredMemory)) throw new TypeError('memory must describe node thresholds')
        const policy = { ...defaultConfiguration().memory, ...config.memory, ...configuredMemory }
        if (!Number.isFinite(policy.harvestAt) || !Number.isFinite(policy.retainAt) ||
            !Number.isFinite(policy.rejectAt) || !Number.isFinite(policy.resumeAt) ||
            policy.retainAt < 0 || policy.harvestAt > 100 || policy.retainAt >= policy.harvestAt ||
            policy.resumeAt < 0 || policy.resumeAt >= policy.rejectAt || policy.rejectAt > 100)
            throw new TypeError('memory requires 0 <= retainAt < harvestAt <= 100 and 0 <= resumeAt < rejectAt <= 100')
        config.memory = policy
        this.initialConfig = config
        this.mode = mode
        this.planner = plan
        this.#server = server
        this.#persistence = persistence
        this.#platformOrganizationUuid = server.organizationId ?? config.organizationId
        this.#treeOptions = { ...options.treeOptions, path: config.persistencePath,
            size: options.treeOptions?.size ?? options.size,
            leafSize: options.treeOptions?.leafSize ?? options.leafSize }
        const availableMemory = options.memoryBaseline?.available
        this.memory = { availableMemory, totalMemory: options.memoryBaseline?.total,
            nodeUsedPercent: 0, hostUsedPercent: 0, peakNodeUsedPercent: 0, harvesting: false, rejecting: false,
            harvestCycles: 0, treesHarvested: 0, harvestError: undefined, lastHarvest: undefined }
        this.trees = new Trees({ persistence, planner: plan, execute: options.execute, diskFirst: mode === 'disk-first',
            awarenessServer: server,
            awarenessExecute: async request => {
                if (this.#closing) return { success: false, error: ['DB is closing'] }
                const result = await this.execute(request)
                if (result.success && typeof server.send === 'function' && !request.execute.endsWith('.read'))
                    try { await server.send(result) } catch {}
                return result
            },
            onHarvest: result => {
                this.memory.harvestCycles++
                this.memory.treesHarvested += result.count
                this.memory.lastHarvest = result
            } })
        this.organizations = Object.freeze({ get: selector => this.#track(async () => {
            const host = isRecord(selector) ? selector.host : undefined
            let organizationId = typeof selector === 'string' ? selector : selector?.organizationId ?? selector?.uuid
            if (host && this.#platformOrganizationUuid) {
                const resolved = await this.getOrganizationId({ host })
                if (organizationId && organizationId !== resolved)
                    throw new Error(`Organization not found for host: ${host}`)
                organizationId = resolved
            }
            const entry = await this.#getOrganization(organizationId)
            const uuid = entry.uuid
            const platform = this.#platformOrganizationUuid
            const record = platform ? await this.#readPlatformOrganization({ uuid }) : undefined
            const tenant = uuid !== platform ? await this.#readOrganizationRecord(entry, { uuid }) : undefined
            return { ...record, ...tenant, uuid, roots: entry.organization.roots, db: entry.organization.db,
                ...(platform === uuid && !record?.host && this.#server.host ? { host: [this.#server.host] } : {}) }
        }) })
        if (server.on) {
            this.#telemetryListener = message => this.#onTelemetry(message.data)
            server.on('telemetry', this.#telemetryListener)
        }
    }

    async initializeLocalOrganization() {
        await this.#getOrganization(this.#platformOrganizationUuid)
    }

    listen() {
        if (typeof this.#server.on !== 'function' || this.#requestListener) return
        this.#requestListener = request => {
            if (typeof request?.execute !== 'string' || !request.execute.startsWith(requestPrefix) ||
                request.response === true || typeof request.success === 'boolean') return request
            return this.execute(request)
        }
        this.#server.on(requestEvent, this.#requestListener)
    }

    async getOrganizationId({ host } = {}) {
        return this.#track(async () => {
            if (typeof host !== 'string' || !host) throw new TypeError('host is required')
            if (!this.#platformOrganizationUuid) throw new Error('Platform organization is required to resolve a host')
            const key = host.toLowerCase()
            const cached = this.#hosts.get(key)
            if (cached !== undefined) return cached
            const uuid = matchesHostname(host, this.#server.host)
                ? this.#platformOrganizationUuid
                : (await this.#readPlatformOrganization({ host }))?.uuid
            if (typeof uuid !== 'string' || !uuid) throw new Error(`Organization not found for host: ${host}`)
            this.#hosts.set(key, uuid)
            return uuid
        })
    }

    async #getOrganization(selector) {
        let uuid = typeof selector === 'string' ? selector : selector?.organizationId ?? selector?.uuid
        const host = isRecord(selector) ? selector.host : undefined
        let record
        if (host && this.#platformOrganizationUuid) {
            const isPlatformHost = matchesHostname(host, this.#server.host) &&
                (!uuid || String(uuid) === String(this.#platformOrganizationUuid))
            if (isPlatformHost) {
                uuid = this.#platformOrganizationUuid
                const resident = this.trees.organizations.get(uuid)
                const hostMappings = resident?.organization?.host
                if (!Array.isArray(hostMappings) ||
                    !hostMappings.some(entry => matchesHostname(entry?.name, host))) {
                    record = await this.#readPlatformOrganization({ uuid })
                }
            } else {
                record = await this.#readPlatformOrganization({ host })
                if (!record || uuid && String(record.uuid) !== String(uuid))
                    throw new Error(`Organization not found for host: ${host}`)
                uuid = record.uuid
            }
        } else if (typeof uuid !== 'string' || !uuid) {
            throw new TypeError('organizationId UUID is required to select a database')
        }

        if (typeof uuid !== 'string' || !uuid)
            throw new Error(`Organization ${uuid ?? host} does not define a UUID`)
        const resident = this.trees.organizations.get(uuid)
        if (resident?.ready) {
            const entry = resident.organization ? resident : await resident.ready
            if (Array.isArray(record?.host)) entry.organization.host = structuredClone(record.host)
            return entry
        }
        const platform = uuid === this.#platformOrganizationUuid
        return this.trees.getOrganization(uuid, async entry => {
            if (!platform && this.#platformOrganizationUuid && !record) {
                record = await this.#readPlatformOrganization({ uuid })
                if (!record) throw new Error(`Organization not found: ${uuid}`)
            }
            return this.#initializeOrganization(entry, record, platform)
        })
    }

    async #initializeOrganization(entry, record, platform) {
        const uuid = entry.uuid
        const roots = record ? record.roots : this.initialConfig.roots
        const organization = await this.trees.initializeOrganization(entry, { roots }, {
            _id: record?._id, path: this.#treeOptions.path, treeOptions: this.#treeOptions,
            guard: operation => this.#track(operation)
        })
        if (record) for (const [key, value] of Object.entries(record)) {
            if (['roots', 'persistence', '_id', 'organizationId', 'uuid'].includes(key) || key in organization) continue
            organization[key] = structuredClone(value)
        }
        if (platform && this.#server.host && organization.host === undefined)
            organization.host = [this.#server.host]
        organization.persistence = Array.isArray(record?.persistence) ? structuredClone(record.persistence) : []

        if (record && JSON.stringify(record.roots) !== JSON.stringify(organization.roots)) {
            const platformOrganization = await this.#getOrganization(this.#platformOrganizationUuid)
            const updated = await this.trees.executeRequest(platformOrganization, {
                execute: 'object.update', organizationId: platformOrganization.uuid,
                ...this.#platformScope(), array: 'organizations',
                object: { uuid, roots: organization.roots }
            })
            if (!updated.success) throw new Error(updated.error?.join('; ') || `Unable to save resolved roots for organization ${uuid}`)
        }
        return organization
    }

    async #readPlatformOrganization({ uuid, host } = {}) {
        const platform = await this.#getOrganization(this.#platformOrganizationUuid)
        return this.#readOrganizationRecord(platform, { uuid, host })
    }

    async #readOrganizationRecord(entry, { uuid, host } = {}) {
        const hostnamePattern = host && `^${host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`
        const selection = host
            ? { filter: { query: { host: { $elemMatch: { name: { $regex: hostnamePattern, $options: 'i' } } } }, limit: 1 } }
            : { object: { uuid } }
        const result = await this.trees.executeRequest(entry, {
            execute: 'object.read', organizationId: entry.uuid,
            ...this.#platformScope(), array: 'organizations',
            ...selection
        })
        if (!result.success) throw new Error(result.error?.join('; ') || 'Unable to resolve organization from the platform')
        return result.object?.find(organization => host
            ? organization.host?.some(entry => matchesHostname(entry?.name, host))
            : String(organization.uuid) === String(uuid))
    }

    #platformScope() {
        return {
            storage: this.initialConfig.storage ?? 'production',
            database: this.initialConfig.database ?? 'app'
        }
    }

    #onTelemetry(sample) {
        if (sample.serverId !== this.#server.id || this.#timestamps.get(sample.workerId) === sample.timestamp) return
        this.#timestamps.set(sample.workerId, sample.timestamp)
        const memory = this.memory
        const hostUsedPercent = Number(sample.memory.max)
        if (!Number.isFinite(hostUsedPercent)) return
        const totalMemory = Number(sample.memory.total) || memory.totalMemory
        const currentAvailable = Number.isFinite(hostUsedPercent) && Number.isFinite(totalMemory) && totalMemory > 0
            ? totalMemory * (1 - hostUsedPercent / 100) : undefined
        const usedPercent = Number.isFinite(memory.availableMemory) && memory.availableMemory > 0 && Number.isFinite(currentAvailable)
            ? Math.max(0, (memory.availableMemory - currentAvailable) / memory.availableMemory * 100) : hostUsedPercent
        memory.hostUsedPercent = hostUsedPercent
        memory.currentAvailableMemory = currentAvailable
        memory.nodeUsedPercent = usedPercent
        memory.peakNodeUsedPercent = Math.max(memory.peakNodeUsedPercent, usedPercent)
        if (usedPercent >= this.initialConfig.memory.rejectAt) memory.rejecting = true
        else if (usedPercent <= this.initialConfig.memory.resumeAt) memory.rejecting = false
        let active = memory.harvesting
        if (usedPercent >= this.initialConfig.memory.harvestAt) active = true
        else if (usedPercent <= this.initialConfig.memory.retainAt) active = false
        memory.harvesting = active
        this.trees.setPressure(active).catch(error => { memory.harvestError = error })
    }

    get config() { return structuredClone(this.initialConfig) }
    get persistence() { return this.#persistence ?? emptyPersistence }
    set persistence(resource) {
        if (resource && (typeof resource.execute !== 'function' || !(resource.queue instanceof Map) || typeof resource.pendingCount !== 'function' || typeof resource.pendingResource !== 'function'))
            throw new TypeError('Persistence must expose execute(request), a queue Map, pendingCount(request) and pendingResource(request)')
        this.#persistence = resource || undefined
        this.trees.options.persistence = this.#persistence
        for (const { trees } of this.trees.organizations.values()) for (const tree of trees.values()) tree.persistence = resource
    }

    setDiskFirst(enabled) {
        this.trees.options.diskFirst = Boolean(enabled)
        return this.trees.options.diskFirst
    }

    async execute(request, { send = false } = {}) {
        request = { ...request }
        if (send) delete request.response
        let outgoing
        request.timeStamp ||= new Date().toISOString()
        const execute = request.execute
        let started = false
        try {
            if (send && (typeof execute !== 'string' || !execute.startsWith(requestPrefix))) {
                return outgoing = { ...request, success: false, error: ['Expected a db.* execute operation'] }
            }
            this.#beginSend()
            started = true
            if (this.#persistence && this.memory.rejecting)
                throw capacityError(this.memory.nodeUsedPercent, this.initialConfig.memory.rejectAt)
            if (typeof execute === 'string' && execute.startsWith('db.persistence.')) {
                const operation = execute.slice('db.persistence.'.length)
                if (!['read', 'write', 'delete', 'has', 'list'].includes(operation))
                    throw new Error('Unsupported persistence operation: ' + operation)
                if (!this.#persistence) throw new Error('Persistence is disabled')
                const { organizationId, kind, primary, uuid, data } = request
                if (typeof organizationId !== 'string' || !organizationId)
                    throw new TypeError('organizationId UUID is required')
                const resource = { operation, organizationId, kind, primary, uuid, path: this.#treeOptions.path, localOnly: true }
                if (operation === 'list') {
                    if (kind !== 'directory') throw new Error('Persistence list requires directory kind')
                    resource.path = encodeURIComponent(organizationId).replaceAll('.', '%2E')
                    if (primary) resource.path += '/' + encodeURIComponent(primary).replaceAll('.', '%2E')
                } else if (!['roots', 'root', 'branch', 'leaf'].includes(kind)) {
                    throw new Error('Unsupported persistence resource kind')
                }
                if (operation === 'write') {
                    if (typeof data !== 'string') throw new TypeError('Persistence write requires string data')
                    resource.data = data
                }
                let value
                try { value = await this.#persistence.execute(resource) }
                catch (error) {
                    const missing = error?.code === 'ENOENT' || error?.code === 'NotFound' || error?.name === 'NotFoundError'
                    if (!missing || !['read', 'has', 'list'].includes(operation)) throw error
                    value = operation === 'has' ? false : operation === 'list' ? [] : undefined
                }
                return outgoing = { ...request, success: true, data: value ?? null }
            }
            const object = request?.object
            let organizationId = request?.organizationId ?? object?.organizationId ??
                (Array.isArray(object) ? object.find(item => item?.organizationId)?.organizationId : undefined)
            if (!request.host && organizationId === this.#platformOrganizationUuid && this.#server.host)
                request.host = this.#server.host
            const host = request.host
            if (!organizationId && host && this.#platformOrganizationUuid &&
                matchesHostname(host, this.#server.host)) {
                organizationId = this.#platformOrganizationUuid
            }
            if (!organizationId && !host)
                throw new TypeError('organizationId UUID or host is required to select a database')

            if (host && this.#platformOrganizationUuid) {
                const resolved = await this.getOrganizationId({ host })
                if (organizationId && organizationId !== resolved)
                    throw new Error(`Organization not found for host: ${host}`)
                organizationId = resolved
            }
            const entry = await this.#getOrganization(organizationId)
            request.organizationId = entry.uuid
            const organization = host ? await this.organizations.get({ organizationId: entry.uuid }) : undefined
            // A read of the database root selects its parent storage. Its
            // database field, if supplied, is the metadata record selector.
            const readDatabaseRoot = execute === 'database.read' || execute === 'db.database.read'
            if (request?.host && Array.isArray(organization?.host)) {
                const mapping = organization.host.find(entry => matchesHostname(entry?.name, request.host))
                if (mapping) {
                    request.storage ??= mapping.storage
                    if (!readDatabaseRoot) request.database ??= mapping.database
                }
            }
            if (entry.uuid === this.#platformOrganizationUuid) {
                const { storage, database } = this.#platformScope()
                request.storage ??= storage
                if (!readDatabaseRoot) request.database ??= database
            }
            if (typeof request.storage !== 'string' || !request.storage.trim() ||
                (!readDatabaseRoot && (typeof request.database !== 'string' || !request.database.trim()))) {
                const target = host ? ` for host "${host}"` : ''
                throw new Error(`Unable to resolve storage and database${target}; provide them explicitly or configure the organization host mapping`)
            }
            if (typeof execute !== 'string' || !execute.startsWith(requestPrefix)) {
                return outgoing = await this.trees.executeRequest(entry, request)
            }
            request.execute = execute.slice(requestPrefix.length)
            const result = await this.trees.executeRequest(entry, request)
            return outgoing = { ...result, execute }
        }
        catch (error) { return outgoing = { ...request, ...(request.execute !== execute && { execute }), success: false, error: [error.message],
            errorCode: error.code ?? 'DB_OPERATION_FAILED', retryable: error.retryable === true,
            ...(error.capacity ? { capacity: error.capacity } : {}) } }
        finally {
            if (started) this.#endSend()
            if (send && outgoing && typeof this.#server.send === 'function') await this.#server.send(outgoing)
        }
    }

    #track(operation) {
        this.#beginSend()
        return Promise.resolve().then(operation).finally(() => this.#endSend())
    }

    #beginSend() {
        if (this.#closing) throw new Error('DB is closing')
        this.#activeSends++
    }

    #endSend() {
        if (--this.#activeSends !== 0 || !this.#drainSends) return
        const resolve = this.#drainSends
        this.#drainSends = undefined
        resolve()
    }

    // Internal diagnostics only; CRUD never waits for the persistence queue.
    async status() { return { ...this.trees.status(), pendingPersistenceCount: this.pendingPersistenceCount } }
    get pendingIndexCount() { return this.trees.pendingIndexCount }
    get pendingPersistenceCount() { return this.persistence.queue.size }

    async close() {
        if (this.#closePromise) return await this.#closePromise
        this.#closing = true
        this.#closePromise = (async () => {
            // Active requests only need a promise when shutdown is waiting.
            await (this.#activeSends ? new Promise(resolve => { this.#drainSends = resolve }) : undefined)
            if (this.#telemetryListener) {
                this.#server.off('telemetry', this.#telemetryListener)
                this.#telemetryListener = undefined
            }
            if (this.#requestListener) {
                this.#server.off(requestEvent, this.#requestListener)
                this.#requestListener = undefined
            }
            await this.trees.close()
            if (typeof this.#persistence?.idle === 'function') await this.#persistence.idle()
            else if (this.#persistence?.queue.size)
                throw new Error('Persistence adapter must expose idle() to close with pending writes')
            if (this.memory.harvestError) throw this.memory.harvestError
            return { success: true }
        })()
        return await this.#closePromise
    }
}

export default { init }
