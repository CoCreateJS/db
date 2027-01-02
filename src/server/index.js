import { dotNotationToObject } from '@cocreate/utils'
import { init as initializePersistence } from './persistence/index.js'
import planner from './trees/planner.js'
import { Trees } from './trees/index.js'
import { registerAwareness } from './persistence/awareness.js'
import { defaultConfiguration } from './configuration.js'
import { databaseRuntimes } from './context.js'
import { copyMutationOutcomes, mutationOutcomes } from './trees/tree/context.js'

export { Tree } from './trees/tree/index.js'

const requestPrefix = 'db.'
const mutationOperations = new Set(['create', 'update', 'delete', 'upsert'])
const shouldSendMutation = request => {
    const execute = request?.execute
    if (typeof execute !== 'string' || !execute.startsWith(requestPrefix) || execute.startsWith('db.persistence.')) return false
    return mutationOperations.has(execute.slice(execute.lastIndexOf('.') + 1))
}
const isAwarenessObjectsMutation = request => {
    const array = typeof request.array === 'string' ? request.array : request.array?.name
    return request.storage === 'system' && request.database === 'awareness' && array === 'objects'
}
function resolvedMutationPayloads(response, outcomes = []) {
    const [, target] = String(response.execute ?? '').split('.')
    const batches = []
    for (const outcome of outcomes) {
        const operation = outcome.operation === 'upsert-create' ? 'create' : outcome.operation
        if (!['create', 'update', 'delete'].includes(operation)) continue
        const record = operation === 'update' ? outcome.mutation : outcome.record
        let batch = batches.at(-1)
        if (!batch || batch.operation !== operation) {
            batch = { operation, records: [] }
            batches.push(batch)
        }
        batch.records.push(record)
    }
    return batches.map(({ operation, records }) => {
        const payload = { ...response, execute: `${requestPrefix}${target}.${operation}`, broadcastSender: false }
        delete payload.request
        delete payload.filter
        delete payload.upsert
        if (operation === 'update') {
            payload.$update = records
            // Logical listeners still receive the resolved public records in object.
        } else {
            // Delete replay matches UUID, while existing logical listeners use the returned record fields.
            payload.object = records
            delete payload.$update
        }
        if (isAwarenessObjectsMutation(response) && Array.isArray(payload.object))
            payload.object = payload.object.map(record => Object.fromEntries(Object.entries(record)))
        return payload
    })
}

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

function mergeConfiguration(config, source) {
    if (!source) return
    const values = { ...source }
    for (const key of ['harvest', 'capacity', 'persistence', 'branch', 'root']) {
        if (isRecord(values[key])) values[key] = { ...config[key], ...values[key] }
    }
    dotNotationToObject(values, config)
}

function validatePolicies(config) {
    const { harvest, capacity } = config
    if (!isRecord(harvest) || typeof harvest.enabled !== 'boolean' ||
        !Number.isFinite(harvest.startAt) || !Number.isFinite(harvest.stopAt) ||
        harvest.stopAt < 0 || harvest.startAt > 100 || harvest.stopAt >= harvest.startAt)
        throw new TypeError('harvest requires 0 <= stopAt < startAt <= 100 and boolean enabled')
    if (!isRecord(capacity) || typeof capacity.enabled !== 'boolean' ||
        !Number.isFinite(capacity.rejectAt) || !Number.isFinite(capacity.resumeAt) ||
        capacity.resumeAt < 0 || capacity.rejectAt > 100 || capacity.resumeAt >= capacity.rejectAt)
        throw new TypeError('capacity requires 0 <= resumeAt < rejectAt <= 100 and boolean enabled')
}

/** Compose a local Tree engine with one replaceable persistence resource. */
async function createRuntime(server = {}, options = {}) {
    const { AsyncLocalStorage } = isNode ? await import('node:async_hooks') : {}
    const localReadContext = AsyncLocalStorage ? new AsyncLocalStorage() : undefined
    const runLocalOnly = callback => localReadContext ? localReadContext.run(true, callback) : callback()
    const memoryBaseline = options.memoryBaselineBytes === undefined ? await readAvailableMemory() :
        { total: undefined, available: options.memoryBaselineBytes }
    const config = options.config
    if (!isRecord(config.seeds)) throw new TypeError('seeds must be an object')
    const path = config.persistence.path
    const configured = options.persistence ?? (config.persistence.enabled === false ? false : server.persistence)
    let db
    let persistence = configured === false ? undefined : configured
    if (!persistence && configured !== false) {
        const reportPersistenceError = (error, request) => {
            const metadata = {}
            for (const key of ['organizationId', 'seed', 'kind', 'uuid', 'operation']) {
                try {
                    const value = request?.[key]
                    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
                        metadata[key] = value
                } catch {}
            }
            let message = 'Persistence operation failed'
            try {
                const value = typeof error === 'string' ? error : error?.message
                if (typeof value === 'string') message = value
            } catch {}
            try {
                let result
                if (options.onError) {
                    result = options.onError(new Error(message), metadata)
                } else if (typeof server.log === 'function') result = server.log('error', message, metadata)
                else result = console.error(message, metadata)
                result?.catch?.(() => {})
            } catch {}
        }
        persistence = await initializePersistence({
            directory: path,
            onError: reportPersistenceError,
            onFailure: (error, request) => {
                config.harvest.enabled = false
                reportPersistenceError(error, request)
                try {
                    const escalation = server.state?.execute?.({ execute: 'state.cordon', value: true })
                    escalation?.catch?.(() => {})
                } catch {}
            },
            server,
            isLocalOnly: () => localReadContext?.getStore() === true,
            awarenessExecute: async request => db
                ? db.execute(request)
                : { success: false, error: ['DB is initializing'] }
        })
    }
    try {
        const mode = options.mode ?? config.mode ?? (isNode || !persistence ? 'adaptive' : 'disk-first')
        if (!modes.has(mode)) throw new Error(`Unsupported database mode: ${mode}`)
        if (persistence && (typeof persistence.execute !== 'function'))
            throw new TypeError('Persistence must expose execute(request)')
        if (!persistence && mode !== 'adaptive') throw new Error(`${mode} mode requires persistence`)
        if (mode === 'disk-cache') {
            await persistence.execute({ operation: 'clear', kind: 'directory' })
        }
        db = new DB({ ...options, config, server, mode, persistence, memoryBaseline, path, runLocalOnly })
        return db
    } catch (error) {
        try { await persistence?.idle?.() } catch {}
        throw error
    }
}

async function init(server = {}, options = {}) {
    const config = defaultConfiguration()
    const sysConfig = await server.config?.get('db')
    mergeConfiguration(config, sysConfig)
    mergeConfiguration(config, options.config)
    if (options.seeds !== undefined) config.seeds = options.seeds
    const runtime = await createRuntime(server, { ...options, config })
    const previousDb = server.db
    let db
    try {
        if (server.organizationId) await runtime.initializeLocalOrganization()
        db = {
            get config() { return runtime.config },
            get availableMemory() { return runtime.memory.availableMemory },
            organizations: runtime.organizations,
            getOrganizationId: runtime.getOrganizationId.bind(runtime),
            async getOrganization(selector) {
                try { return await runtime.organizations.get(selector) }
                catch (error) { return { serverOrganization: false, error: error.message } }
            },
            execute: runtime.execute.bind(runtime),
            trees: Object.freeze({ close: runtime.trees.close.bind(runtime.trees) }),
            persistence: runtime.persistence
        }
        databaseRuntimes.set(db, runtime)
        if (server.organizationId && server.config?.query) {
            server.db = db
            const dbConfig = await server.config.query('db')
            mergeConfiguration(config, dbConfig)
            validatePolicies(config)
        }
        runtime.listen()
        return db
    } catch (error) {
        if (db) databaseRuntimes.delete(db)
        if (server.db === db) {
            if (previousDb === undefined) delete server.db
            else server.db = previousDb
        }
        try { await runtime.trees.close() } catch {}
        try { await runtime.persistence?.idle?.() } catch {}
        throw error
    }
}

class DB {
    #server
    #telemetryListener
    #treeOptions
    #timestamps = new Map()
    #hosts = new Map()
    #platformOrganizationUuid

    constructor(options) {
        const { server, persistence, config, mode } = options
        const plan = options.planner ?? planner
        if (typeof plan !== 'function') throw new TypeError('planner must be a function')
        if (options.execute !== undefined && typeof options.execute !== 'function') throw new TypeError('execute must be a function')
        validatePolicies(config)
        this.config = config
        this.mode = mode
        this.planner = plan
        this.#server = server
        this.persistence = persistence
        this.#platformOrganizationUuid = server.organizationId ?? config.organizationId
        this.#treeOptions = { ...options.treeOptions, path: config.persistence.path,
            branch: options.treeOptions?.branch ?? config.branch,
            root: options.treeOptions?.root ?? config.root }
        const availableMemory = options.memoryBaseline?.available
        this.memory = { availableMemory, totalMemory: options.memoryBaseline?.total,
            nodeUsedPercent: 0, hostUsedPercent: 0, peakNodeUsedPercent: 0, harvesting: false, rejecting: false,
            harvestCycles: 0, treesHarvested: 0, harvestError: undefined, lastHarvest: undefined }
        const runtime = this
        this.trees = new Trees({ config: () => this.config, get persistence() { return runtime.persistence },
            planner: plan, execute: options.execute, diskFirst: mode === 'disk-first',
            participant: { serverId: server.id, workerId: server.workerId },
            runLocalOnly: options.runLocalOnly,
            emitIndexed: typeof server.emit === 'function' ? payload => server.emit('indexed', payload) : undefined,
            onHarvest: result => {
                this.memory.harvestCycles++
                this.memory.treesHarvested += result.count
                this.memory.lastHarvest = result
            } })
        this.organizations = Object.freeze({ get: async selector => {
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
            const platformFields = { ...record }
            const tenantFields = { ...tenant }
            delete platformFields.persistence
            delete platformFields.storage
            delete tenantFields.persistence
            delete tenantFields.storage
            return { ...platformFields, ...tenantFields, uuid, seeds: entry.organization.seeds, db: entry.organization.db,
                ...(typeof entry.organization.storage === 'string' ? { storage: entry.organization.storage } : {}),
                ...(platform === uuid && !record?.host && this.#server.host ? { host: [this.#server.host] } : {}) }
        } })
    }

    async initializeLocalOrganization() {
        await this.#getOrganization(this.#platformOrganizationUuid)
    }

    listen() {
        if (typeof this.#server.on !== 'function' || this.#telemetryListener) return
        this.#telemetryListener = message => this.#onTelemetry(message.data)
        this.#server.on('telemetry', this.#telemetryListener)
        this.#server.on('clientDisconnected', async ({ organizationId, clientId, clusterId, serverId, workerId }) => {
            if (!organizationId || !clientId || !serverId || workerId == null) return
            await registerAwareness((request, options) => this.execute(request, options), {
                organizationId,
                participant: { clientId, serverId: String(serverId), workerId,
                    ...(clusterId == null ? {} : { clusterId }) },
                operation: 'delete'
            }, { separator: '; ', errorMessage: 'Client awareness cleanup failed' })
        })
    }

    async getOrganizationId({ host } = {}) {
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
        const seeds = record ? record.seeds : this.config.seeds
        const organization = await this.trees.initializeOrganization(entry, { seeds }, {
            path: this.#treeOptions.path, treeOptions: this.#treeOptions,
            guard: operation => {
                this.#checkCapacity()
                return operation()
            }
        })
        if (record) for (const [key, value] of Object.entries(record)) {
            if (['seeds', 'persistence', 'storage', 'organizationId', 'uuid'].includes(key) || key in organization) continue
            organization[key] = structuredClone(value)
        }
        if (platform && this.#server.host && organization.host === undefined)
            organization.host = [this.#server.host]
        organization.storage = typeof record?.storage === 'string' ? record.storage : undefined

        if (record && JSON.stringify(record.seeds) !== JSON.stringify(organization.seeds)) {
            const platformOrganization = await this.#getOrganization(this.#platformOrganizationUuid)
            const updated = await this.trees.executeRequest(platformOrganization, {
                execute: 'object.update', organizationId: platformOrganization.uuid,
                ...this.#platformScope(), array: 'organizations',
                object: { uuid, seeds: organization.seeds }
            })
            if (!updated.success) throw new Error(updated.error?.join('; ') || `Unable to save resolved seeds for organization ${uuid}`)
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
            storage: this.config.storage ?? 'production',
            database: this.config.database ?? 'app'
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
        this.#updateCapacity()
        let active = memory.harvesting
        const harvest = this.config.harvest
        if (!harvest.enabled) active = false
        else if (usedPercent >= harvest.startAt) active = true
        else if (usedPercent <= harvest.stopAt) active = false
        memory.harvesting = active
        this.trees.setPressure(active).catch(error => { memory.harvestError = error })
    }

    #checkCapacity() {
        if (this.#updateCapacity())
            throw capacityError(this.memory.nodeUsedPercent, this.config.capacity.rejectAt)
    }

    #updateCapacity() {
        const { enabled, rejectAt, resumeAt } = this.config.capacity
        const memory = this.memory
        if (!enabled) memory.rejecting = false
        else if (memory.nodeUsedPercent >= rejectAt) memory.rejecting = true
        else if (memory.nodeUsedPercent <= resumeAt) memory.rejecting = false
        return memory.rejecting
    }

    setDiskFirst(enabled) {
        this.trees.options.diskFirst = Boolean(enabled)
        return this.trees.options.diskFirst
    }

    #registerClientAccess(request, addresses) {
        const serverId = this.#server.id
        const workerId = this.#server.workerId
        const clusterId = this.#server.clusterId
        if (typeof request.clientId !== 'string' || !request.clientId || serverId == null || workerId == null ||
            request.serverId != null || request.workerId != null || request.clusterId != null ||
            addresses.some(address => address.storage === 'system' && address.database === 'awareness')) return

        const holder = {
            clientId: request.clientId,
            ...(clusterId == null ? {} : { clusterId }),
            serverId: String(serverId),
            workerId
        }
        const report = error => {
            try {
                const result = typeof this.#server.log === 'function'
                    ? this.#server.log('error', error.message, { organizationId: request.organizationId })
                    : console.error(error)
                result?.catch?.(() => {})
            } catch {}
        }
        void Promise.all(addresses.map(address => registerAwareness(
            (payload, options) => this.execute(payload, options),
            { organizationId: request.organizationId, address, participant: holder },
            { send: false, separator: '; ', errorMessage: 'Client Awareness registration failed' }
        ))).catch(report)
    }

    async execute(request, options = {}) {
        const send = options.send ?? shouldSendMutation(request)
        request = { ...request }
        delete request.awareness
        if (send) delete request.response
        let outgoing
        request.timeStamp ||= new Date().toISOString()
        const execute = request.execute
        try {
            if (send && (typeof execute !== 'string' || !execute.startsWith(requestPrefix))) {
                return outgoing = { ...request, success: false, error: ['Expected a db.* execute operation'] }
            }
            this.#checkCapacity()
            if (typeof execute === 'string' && execute.startsWith('db.persistence.')) {
                const operation = execute.slice('db.persistence.'.length)
                if (!['read', 'write', 'delete', 'has', 'list', 'import', 'export', 'sync'].includes(operation))
                    throw new Error('Unsupported persistence operation: ' + operation)
                if (!this.persistence) throw new Error('Persistence is disabled')
                if (operation === 'import' || operation === 'export' || operation === 'sync') {
                    const { organizationId, seed, seeds, storage, server } = request
                    if (operation !== 'sync' && seed !== undefined)
                        throw new Error('Persistence import and export support organizationId scope only')
                    const value = await this.persistence.execute({
                        operation, organizationId, ...(operation === 'sync' ? { seed, seeds } : {}),
                        storage, server, path: this.#treeOptions.path
                    })
                    return outgoing = { ...request, success: true, data: value }
                }
                const { organizationId, kind, seed, seeds, uuid, key, data, cursor, limit, bytes, position, length } = request
                const organizationListing = operation === 'list' && kind === 'organization'
                if (!organizationListing && (typeof organizationId !== 'string' || !organizationId))
                    throw new TypeError('organizationId UUID is required')
                const resource = { operation, organizationId, kind, seed, seeds, uuid, key, path: this.#treeOptions.path, localOnly: true,
                    ...(cursor === undefined ? {} : { cursor }), ...(limit === undefined ? {} : { limit }),
                    ...(kind === 'binary' && bytes === true ? { bytes: true } : {}),
                    ...(position === undefined ? {} : { position }), ...(length === undefined ? {} : { length }) }
                if (operation === 'list') {
                    if (!['organization', 'sprout', 'branch', 'root', 'leaf'].includes(kind)) throw new Error('Unsupported persistence list kind')
                } else if (!['sprouts', 'sprout', 'branch', 'root', 'leaf'].includes(kind) &&
                    !(kind === 'binary' && ['read', 'write'].includes(operation))) {
                    throw new Error('Unsupported persistence resource kind')
                }
                if (kind === 'sprouts') {
                    resource.seed = organizationId
                    resource.uuid = organizationId
                } else if (kind === 'sprout') {
                    resource.uuid = uuid ?? seed
                }
                if (operation === 'write') {
                    if (kind === 'binary' ? !(data instanceof Uint8Array) ||
                        typeof SharedArrayBuffer !== 'undefined' && data.buffer instanceof SharedArrayBuffer :
                        typeof data !== 'string')
                        throw new TypeError(kind === 'binary' ? 'Persistence binary write requires bytes' : 'Persistence write requires string data')
                    resource.data = data
                }
                let value
                try { value = await this.persistence.execute(resource) }
                catch (error) {
                    const missing = error?.code === 'ENOENT' || error?.code === 'NotFound' || error?.name === 'NotFoundError'
                    if (!missing || !['read', 'has', 'list'].includes(operation)) throw error
                    value = operation === 'has' ? false : operation === 'list' ? [] : undefined
                }
                if (value?.accepted === false) throw new Error('Persistence write was not accepted')
                return outgoing = { ...request, success: true, data: value ?? null }
            }
            const object = request?.object
            let organizationId = request?.organizationId ?? object?.organizationId ??
                (Array.isArray(object) ? object.find(item => item?.organizationId)?.organizationId : undefined)
            if (!organizationId && !request.host)
                organizationId = this.#platformOrganizationUuid
            if (!request.host && organizationId === this.#platformOrganizationUuid && this.#server.host)
                request.host = this.#server.host
            const host = request.host
            if (!organizationId && host && this.#platformOrganizationUuid &&
                matchesHostname(host, this.#server.host)) {
                organizationId = this.#platformOrganizationUuid
            }

            if (host && this.#platformOrganizationUuid) {
                const resolved = await this.getOrganizationId({ host })
                if (organizationId && organizationId !== resolved)
                    throw new Error(`Organization not found for host: ${host}`)
                organizationId = resolved
            }
            const entry = await this.#getOrganization(organizationId)
            request.organizationId = entry.uuid
            const organization = host ? await this.organizations.get({ organizationId: entry.uuid }) : undefined
            // A read of the database seed selects its parent storage. Its
            // database field, if supplied, is the metadata record selector.
            const readDatabaseSeed = execute === 'database.read' || execute === 'db.database.read'
            if (request?.host && Array.isArray(organization?.host)) {
                const mapping = organization.host.find(entry => matchesHostname(entry?.name, request.host))
                if (mapping) {
                    request.storage ??= mapping.storage
                    if (!readDatabaseSeed) request.database ??= mapping.database
                }
            }
            if (entry.uuid === this.#platformOrganizationUuid) {
                const { storage, database } = this.#platformScope()
                request.storage ??= storage
                if (!readDatabaseSeed) request.database ??= database
            }
            if (typeof request.storage !== 'string' || !request.storage.trim() ||
                (!readDatabaseSeed && (typeof request.database !== 'string' || !request.database.trim()))) {
                const target = host ? ` for host "${host}"` : ''
                throw new Error(`Unable to resolve storage and database${target}; provide them explicitly or configure the organization host mapping`)
            }
            if (typeof execute !== 'string' || !execute.startsWith(requestPrefix)) {
                return outgoing = await this.trees.executeRequest(entry, request, request,
                    (payload, addresses) => this.#registerClientAccess(payload, addresses))
            }
            request.execute = execute.slice(requestPrefix.length)
            const result = await this.trees.executeRequest(entry, request, request,
                (payload, addresses) => this.#registerClientAccess(payload, addresses))
            return outgoing = copyMutationOutcomes(result, { ...result, execute })
        }
        catch (error) { return outgoing = { ...request, ...(request.execute !== execute && { execute }), success: false, error: [error.message],
            errorCode: error.code ?? 'DB_OPERATION_FAILED', retryable: error.retryable === true,
            ...(error.capacity ? { capacity: error.capacity } : {}) } }
        finally {
            if (send && outgoing && typeof this.#server.send === 'function') {
                const dbExecute = typeof outgoing.execute === 'string' && outgoing.execute.startsWith(requestPrefix)
                const operation = dbExecute ? outgoing.execute.slice(requestPrefix.length).split('.').at(-1) : undefined
                if (dbExecute && mutationOperations.has(operation)) {
                    for (const payload of resolvedMutationPayloads(outgoing, mutationOutcomes.get(outgoing))) {
                        await this.#server.send(payload)
                    }
                } else await this.#server.send(outgoing)
            }
        }
    }

    // Internal diagnostics only; CRUD never waits for filesystem materialization.
    async status() { return this.trees.status() }
    get pendingIndexCount() { return this.trees.pendingIndexCount }


}

export default { init }
