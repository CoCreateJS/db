import Disk from '@cocreate/disk'
import { emptyPersistence } from './persistence.js'
import planner from './tree/planner.js'
import { Trees } from './trees.js'
import { Organization } from './organization.js'

const modes = new Set(['adaptive', 'disk-first', 'disk-cache'])
const isNode = typeof globalThis.process?.versions?.node === 'string'
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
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

export function defaultConfiguration() {
    return {
        version: '1.0.0',
        roots: {
            storage: { database: { array: { object: {}, index: {} } } }
        },
        indexes: [],
        leaves: {},
        memory: { harvestAt: 75, retainAt: 50, rejectAt: 85, resumeAt: 80 }
    }
}

export function createConfiguration(config = {}) {
    const defaults = defaultConfiguration()
    const source = isRecord(config) ? config : {}
    const roots = source.roots ?? defaults.roots
    if (!isRecord(roots)) throw new TypeError('roots must be an ordinary object')
    return {
        ...source,
        version: source.version ?? defaults.version,
        roots: structuredClone(roots),
        leaves: structuredClone(source.leaves ?? {}),
        indexes: structuredClone(source.indexes ?? [])
    }
}

/** Compose a local Tree engine with one replaceable persistence resource. */
export async function createRuntime(server = {}, options = {}) {
    const memoryBaseline = options.memoryBaselineBytes === undefined ? await readAvailableMemory() :
        { total: undefined, available: options.memoryBaselineBytes }
    const config = createConfiguration({ ...options.config,
        ...(options.basePath === undefined ? {} : { basePath: options.basePath }),
        ...(options.roots === undefined ? {} : { roots: options.roots }) })
    const path = options.basePath ?? options.directory ?? config.path ?? config.basePath ?? config.directory
    const configured = options.persistence ?? (config.persistence === false ? false : server.persistence)
    const persistence = configured === false ? undefined : configured ?? await Disk.init({
        directory: path,
        concurrency: options.concurrency ?? config.concurrency,
        onError: options.onError
    })
    const mode = options.mode ?? config.mode ?? (isNode || !persistence ? 'adaptive' : 'disk-first')
    if (!modes.has(mode)) throw new Error(`Unsupported database mode: ${mode}`)
    if (persistence && (typeof persistence.execute !== 'function' || !persistence.queue))
        throw new TypeError('Persistence must expose execute(request) and queue')
    if (!persistence && mode !== 'adaptive') throw new Error(`${mode} mode requires persistence`)
    if (mode === 'disk-cache') {
        await persistence.execute({ operation: 'clear', kind: 'directory' })
    }
    const db = new DB({ ...options, config, server, mode, persistence, memoryBaseline, path })
    if (mode === 'disk-first') db.setDiskFirst(true)
    return db
}

export async function init(server = {}, options = {}) {
    let config = options.config
    if (config === undefined && options.prompt !== false) {
        const { default: Config } = await import('@cocreate/config')
        const result = await Config.prompt(options.questions ?? { db: {} }, true, options.questions !== undefined)
        config = result?.db
    }
    const runtime = await createRuntime(server, { ...options, config })
    const db = {
        get config() { return runtime.config },
        get availableMemory() { return runtime.memory.availableMemory },
        organizations: runtime.organizations,
        get persistence() { return runtime.persistence },
        set persistence(resource) { runtime.persistence = resource },
        send: runtime.send.bind(runtime)
    }
    databaseRuntimes.set(db, runtime)
    return db
}

class DB {
    #server
    #organizations = new Map()
    #telemetryListener
    #persistence
    #treeOptions
    #timestamps = new Map()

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
        this.#treeOptions = { ...options.treeOptions, path: options.path,
            size: options.treeOptions?.size ?? options.size,
            leafSize: options.treeOptions?.leafSize ?? options.leafSize }
        const availableMemory = options.memoryBaseline?.available
        this.memory = { availableMemory, totalMemory: options.memoryBaseline?.total,
            nodeUsedPercent: 0, hostUsedPercent: 0, peakNodeUsedPercent: 0, harvesting: false, rejecting: false,
            harvestCycles: 0, treesHarvested: 0, harvestError: undefined, lastHarvest: undefined }
        this.trees = new Trees({ persistence, planner: plan, execute: options.execute, diskFirst: mode === 'disk-first',
            onHarvest: result => {
                this.memory.harvestCycles++
                this.memory.treesHarvested += result.count
                this.memory.lastHarvest = result
            } })
        this.organizations = Object.freeze({ get: this.#getOrganization.bind(this) })
        if (server.on) {
            this.#telemetryListener = message => this.#onTelemetry(message.data)
            server.on('telemetry', this.#telemetryListener)
        }
    }

    async #getOrganization(id) {
        if (typeof id !== 'string' || !id) throw new TypeError('organization_id is required to select a database')
        let pending = this.#organizations.get(id)
        if (!pending) {
            const organization = new Organization(id, { persistence: this.#persistence,
                path: this.#treeOptions.path, treeOptions: this.#treeOptions, dispatch: command => this.trees.execute({ ...command, organization_id: id }) })
            pending = organization.init(this.initialConfig)
            this.#organizations.set(id, pending)
            pending.catch(() => { if (this.#organizations.get(id) === pending) this.#organizations.delete(id) })
        }
        return await pending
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
        this.trees.execute({ operation: 'pressure', active }).catch(error => { memory.harvestError = error })
    }

    get config() { return structuredClone(this.initialConfig) }
    get persistence() { return this.#persistence ?? emptyPersistence }
    set persistence(resource) {
        if (resource && (typeof resource.execute !== 'function' || !resource.queue))
            throw new TypeError('Persistence must expose execute(request) and queue')
        this.#persistence = resource || undefined
        this.trees.options.persistence = this.#persistence
        for (const tables of this.trees.organizations.values()) for (const tree of tables.values()) tree.persistence = resource
        for (const pending of this.#organizations.values()) pending.then(organization => { organization.persistence = this.persistence })
    }

    setDiskFirst(enabled) {
        this.trees.options.diskFirst = Boolean(enabled)
        return this.trees.options.diskFirst
    }

    async send(request) {
        try {
            if (this.#persistence && this.memory.rejecting)
                throw capacityError(this.memory.nodeUsedPercent, this.initialConfig.memory.rejectAt)
            const object = request?.object
            const organizationId = request?.organization_id ?? object?.organization_id ??
                (Array.isArray(object) ? object.find(item => item?.organization_id)?.organization_id : undefined)
            return await (await this.#getOrganization(organizationId)).execute(request)
        }
        catch (error) { return { ...request, success: false, error: [error.message],
            errorCode: error.code ?? 'DB_OPERATION_FAILED', retryable: error.retryable === true,
            ...(error.capacity ? { capacity: error.capacity } : {}) } }
    }

    // Internal diagnostics only; CRUD never waits for the persistence queue.
    async status() { return { ...this.trees.status(), pendingPersistenceCount: this.pendingPersistenceCount } }
    get pendingIndexCount() { return this.trees.pendingIndexCount }
    get pendingPersistenceCount() {
        let count = this.trees.pendingPersistenceCount
        for (const id of this.#organizations.keys()) count += (this.persistence.queue[id]?.size ?? 0)
        return count
    }

    async close() {
        if (this.#telemetryListener) {
            this.#server.off('telemetry', this.#telemetryListener)
            this.#telemetryListener = undefined
        }
        await this.trees.execute({ operation: 'pressure', active: false })
        for (const pending of this.#organizations.values()) await (await pending).close()
        this.#organizations.clear()
        await this.trees.close()
        if (this.memory.harvestError) throw this.memory.harvestError
    }
}

// Internal diagnostics only; not exported from the package entry.
export const databaseRuntimes = new WeakMap()
