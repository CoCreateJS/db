import { positionRead, positionResponse } from '../../position.js'
import { touchRevision } from './revision.js'
import { sortData, groupData, compileKey, createUpdate } from '@cocreate/utils'
import { normalizeReadSliceQuery, validateQuery } from './query.js'
import { emptyPersistence, persistencePath } from '../persistence/index.js'
import { Tree } from './tree/index.js'
import { copyMutationOutcomes, mutationOutcomes, treeContexts } from './tree/context.js'
import { retrieveIdentity, find } from './tree/execute.js'
import { getEvaluationPaths } from './tree/leaves.js'
import { resolveValues } from '../../evaluate.js'
import { resourceAddress } from '../persistence/awareness.js'
import { applicationResponse, binaryReferences, isBinaryReference, readObjectBinaries } from './binary.js'

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const invalidSeedName = new Set(['__proto__', 'constructor', 'prototype', '$'])
const clientAddressDimensions = {
    storage: [],
    database: ['storage'],
    array: ['storage', 'database'],
    object: ['storage', 'database', 'array']
}
const clientParentSeed = { database: 'storage', array: 'database', object: 'array' }

function readBytesTargets(object, modifiers) {
    const targets = new Map()
    for (const [path, descriptor] of modifiers ?? []) {
        const parts = path.replace(/\[(\d+)\]/g, '.$1').split('.')
        let parent = object, key, missing = false
        for (let index = 0; index < parts.length; index++) {
            key = parts[index]
            if (parent === null || typeof parent !== 'object' || !Object.hasOwn(parent, key)) {
                missing = true
                break
            }
            const property = Object.getOwnPropertyDescriptor(parent, key)
            if (!property || !Object.hasOwn(property, 'value')) throw new Error('Invalid read $bytes target')
            if (index < parts.length - 1 && (property.value === null || typeof property.value !== 'object')) {
                missing = true
                break
            }
            if (index < parts.length - 1) {
                const child = property.value
                const detached = Array.isArray(child)
                    ? child.slice()
                    : Object.assign(Object.create(Object.getPrototypeOf(child)), child)
                parent[key] = detached
                parent = detached
            } else if (property.value === undefined) missing = true
            else if (!isBinaryReference(property.value)) throw new Error('Invalid read $bytes target')
            else {
                // Give this property its own marker so response-local byte indexes
                // remain independent when resident objects share a marker object.
                parent[key] = { $binary: property.value.$binary }
                targets.set(path, descriptor)
            }
        }
        if (missing) continue
    }
    return targets
}

function clientAddress(seed, seeds, uuid) {
    const dimensions = clientAddressDimensions[seed]
    if (!dimensions) return undefined
    const scope = Object.fromEntries(dimensions
        .filter(key => seeds?.[key] !== undefined)
        .map(key => [key, seeds[key]]))
    return resourceAddress({ kind: uuid === undefined ? 'sprout' : 'leaf', uuid, seeds: scope })
}

function normalizeSeeds(input) {
    if (!isRecord(input)) throw new TypeError('seeds must be an ordinary object')
    const entries = Object.create(null)
    for (const [name, value] of Object.entries(input)) {
        if (!name || name.includes('.') || invalidSeedName.has(name)) throw new Error('Invalid seed name')
        if (!isRecord(value) || Object.keys(value).some(key => key !== 'parent'))
            throw new TypeError(`Seed ${name} must contain only parent`)
        entries[name] = { ...value }
    }
    for (const [name, entry] of Object.entries(entries)) {
        if (entry.parent !== undefined && (typeof entry.parent !== 'string' || !Object.hasOwn(entries, entry.parent)))
            throw new Error(`Unknown parent seed for ${name}: ${entry.parent}`)
        const seen = new Set([name])
        let parent = entry.parent
        while (parent !== undefined) {
            if (seen.has(parent)) throw new Error('Cyclic seed configuration')
            seen.add(parent)
            parent = entries[parent]?.parent
        }
    }
    return entries
}

function seedSchema(seeds) {
    const nodes = Object.create(null)
    for (const name of Object.keys(seeds)) nodes[name] = Object.create(null)
    const schema = Object.create(null)
    for (const [name, entry] of Object.entries(seeds)) {
        const parent = entry.parent === undefined ? schema : nodes[entry.parent]
        parent[name] = nodes[name]
    }
    return schema
}

function mergeSeedLayouts(target, source) {
    const merged = { ...target }
    for (const [name, value] of Object.entries(source)) {
        merged[name] = Object.hasOwn(merged, name)
            ? mergeSeedLayouts(merged[name], value)
            : value
    }
    return merged
}

function reference(payload, seed) {
    const value = payload[seed.startsWith('$') ? seed.slice(1) : seed]
    if (typeof value === 'string' && value) return { name: value }
    if (isRecord(value)) return value.uuid ? { uuid: value.uuid } : value.name ? { name: value.name } : undefined
}

/** Instance-local Trees, indexing, storage queues and harvesting. */
export class Trees {
    #treeLayouts = new WeakMap()

    constructor(options = {}) {
        this.options = options
        this.organizations = new Map()
        this.harvesting = false
        this.harvestQueue = Promise.resolve()
        this.harvested = 0
    }

    get pendingIndexCount() {
        let count = 0
        for (const entry of this.organizations.values()) for (const tree of entry.trees.values())
            count += treeContexts.get(tree)?.pendingIndexCount ?? 0
        return count
    }

    #entry(uuid) {
        let entry = this.organizations.get(uuid)
        if (!entry) {
            entry = { uuid, trees: new Map(), active: 0,
                getData() { return { created: this.created, updated: this.updated, bytes: this.bytes, seeds: this.seeds } } }
            this.organizations.set(uuid, entry)
        }
        return entry
    }

    getOrganization(uuid, initialize) {
        const entry = this.#entry(uuid)
        if (!entry.ready) {
            const ready = this.#withOrganization(entry, async () => {
                entry.organization = await initialize(entry)
                return entry
            })
            entry.initialize = initialize
            entry.ready = ready
            ready.catch(() => {
                if (this.organizations.get(uuid) !== entry || entry.ready !== ready) return
                if (entry.trees.size) entry.ready = undefined
                else this.organizations.delete(uuid)
            })
        }
        return entry.ready
    }

    get(organizationId, uuid, config) {
        const entry = this.#entry(organizationId)
        return this.#withOrganization(entry, async () => {
            const tree = await this.#getTree(entry, uuid, config)
            if (entry.eviction) this.#idle(entry, tree)
            return tree
        })
    }

    async #getTree(entry, uuid, config, ownedLayout = false) {
        const tables = entry.trees
        let tree = tables.get(uuid)
        if (treeContexts.has(tree) && !entry.eviction) { this.#idle(entry, tree); tree = tables.get(uuid) }
        if (!tree) {
            tree = new Tree()
            tree.uuid = uuid
            tree.organizationId = entry.uuid ?? 'standalone'
            if (this.options.emitIndexed) tree.emitIndexed = this.options.emitIndexed
            if (this.options.persistence) tree.persistence = this.options.persistence
            if (this.options.planner) tree.planner = this.options.planner
            if (this.options.execute) tree.execute = this.options.execute
            tables.set(uuid, tree)
        }
        if (config?.persistenceSeeds !== undefined) tree.seeds = config.persistenceSeeds
        tree.active++
        try {
            if (!treeContexts.has(tree)) await tree.init(config)
            const context = treeContexts.get(tree)
            if (ownedLayout && config?.seeds && !context.matchesSeeds(config.seeds))
                await context.configureSeeds(config.seeds)
            if (!this.#treeLayouts.has(tree)) context.onIndexed = error => this.#idle(entry, tree, error)
            this.#treeLayouts.set(tree, ownedLayout ? config?.seeds : undefined)
        }
        catch (error) { if (tables.get(uuid) === tree) tables.delete(uuid); throw error }
        finally { tree.active-- }
        return tree
    }

    #dropping = new WeakSet()

    async #withOrganization(entry, operation) {
        entry.active++
        try { return await operation() }
        finally {
            entry.active--
            if (entry.eviction && !entry.active) {
                for (const tree of entry.trees.values()) {
                    const error = treeContexts.get(tree)?.indexError
                    if (error) entry.eviction.reject(error)
                    else this.#drop(entry, tree)
                }
            }
            this.#evict(entry)
        }
    }

    #evict(entry) {
        if (entry.active || entry.trees.size) {
            if (entry.trees.size) entry.harvestedEmpty = false
            return
        }
        if (!entry.eviction && !entry.harvestedEmpty) return
        if (this.organizations.get(entry.uuid) === entry) this.organizations.delete(entry.uuid)
        entry.eviction?.resolve()
        entry.harvestedEmpty = false
    }

    #drop(entry, tree) {
        if (!treeContexts.get(tree)?.canDrop || entry?.trees.get(tree.uuid) !== tree) return false
        entry.trees.delete(tree.uuid)
        this.#dropping.delete(tree)
        if (!entry.trees.size && !entry.eviction) entry.harvestedEmpty = true
        this.#evict(entry)
        return true
    }

    #idle(entry, tree, error) {
        const context = treeContexts.get(tree)
        if (error && entry.eviction) entry.eviction.reject(error)
        if (entry.eviction || this.#dropping.has(tree) || (this.options.config?.().harvest.enabled !== false && (this.options.diskFirst || context?.diskFirst)))
            this.#drop(entry, tree)
        this.scheduleHarvest()
    }

    status(organizationId) {
        const trees = []
        for (const [id, entry] of this.organizations) {
            if (organizationId !== undefined && id !== organizationId) continue
            for (const tree of entry.trees.values()) {
                const context = treeContexts.get(tree)
                trees.push({ organizationId: id, uuid: tree.uuid, weight: tree.weight, active: tree.active,
                    pendingIndexCount: context?.pendingIndexCount ?? 0, canDrop: context?.canDrop ?? false,
                    leafCount: context?.leafCount ?? 0 })
            }
        }
        return { trees, pendingIndexCount: trees.reduce((sum, tree) => sum + tree.pendingIndexCount, 0),
            harvested: this.harvested }
    }

    #lowestWeight(organizationId, attempted = new Set()) {
        let candidate
        for (const [id, { trees }] of this.organizations) {
            if (organizationId !== undefined && id !== organizationId) continue
            for (const tree of trees.values()) {
                if (attempted.has(tree) || !treeContexts.get(tree)?.canDrop) continue
                if (!candidate || tree.weight < candidate.weight ||
                    tree.weight === candidate.weight && tree.uuid.localeCompare(candidate.uuid) < 0) candidate = tree
            }
        }
        return candidate
    }

    async harvest({ organizationId, uuid, limit = Infinity, pressure = false } = {}) {
        if (limit !== Infinity && (!Number.isInteger(limit) || limit < 0)) throw new TypeError('Harvesting limit must be a non-negative integer')
        let count = 0
        const remove = tree => {
            if (pressure && (!this.harvesting || this.options.config?.().harvest.enabled === false)) return
            if (this.#drop(this.organizations.get(tree.organizationId), tree)) count++
        }
        if (limit === Infinity && uuid === undefined) {
            for (const [id, { trees }] of this.organizations) {
                if (organizationId !== undefined && id !== organizationId) continue
                for (const tree of trees.values()) remove(tree)
            }
        } else {
            const attempted = new Set()
            while (count < limit) {
                const tree = uuid === undefined ? this.#lowestWeight(organizationId, attempted) : this.organizations.get(organizationId)?.trees.get(uuid)
                if (!tree) break
                attempted.add(tree)
                remove(tree)
                if (uuid !== undefined) break
            }
        }
        this.harvested += count
        if (count) this.options.onHarvest?.({ count })
        return { count }
    }

    scheduleHarvest() {
        if (!this.harvesting || this.scheduled || this.options.config?.().harvest.enabled === false) return
        this.scheduled = true
        let failed = false
        this.harvestQueue = (async () => {
            while (this.harvesting && this.options.config?.().harvest.enabled !== false) {
                if (!(await this.harvest({ limit: 1, pressure: true })).count) break
                await new Promise(resolve => setTimeout(resolve, 0))
            }
        })().catch(error => { this.error = error; failed = true }).finally(() => {
            this.scheduled = false
            // An idle transition can call scheduleHarvest while this pass is still
            // marked scheduled. If that happens after the pass's last eligibility
            // check, the newly droppable tree would otherwise wait for another
            // pressure/idle event. Recheck after clearing the guard to close that gap.
            if (!failed && this.harvesting && this.options.config?.().harvest.enabled !== false && this.#lowestWeight())
                this.scheduleHarvest()
        })
    }

    async setPressure(active) {
        this.harvesting = active
        this.scheduleHarvest()
    }

    async #executeTree(entry, { operation, uuid, config, request, seeds, seed, logicalSeeds, indexDefinitions,
        evaluationPayload, readOrigins, primary }) {
        const tables = entry.trees
        if (operation === 'drop') {
            const tree = tables.get(uuid)
            if (tree && !this.#drop(entry, tree)) this.#dropping.add(tree)
            return
        }
        let tree = tables.get(uuid)
        let context = treeContexts.get(tree)
        const layout = config?.seeds ?? this.#treeLayout(entry, seed, logicalSeeds).seeds
        let pending
        // A resident Tree with the current schema can be pinned immediately.
        // Disk-first and memory pressure still run the normal residency checks.
        if (!context || this.#treeLayouts.get(tree) !== layout || this.harvesting ||
            this.options.diskFirst || context.diskFirst) {
            pending = this.#getTree(entry, uuid, config ?? this.#treeConfiguration(entry, seed, logicalSeeds), operation !== 'configure')
            tree = tables.get(uuid) ?? await pending
        }
        tree.active++
        try {
            if (pending) {
                await pending
                context = treeContexts.get(tree)
            }
            switch (operation) {
                case 'execute': {
                    tree.indexDefinitions = indexDefinitions
                    return await tree.execute(request, evaluationPayload, readOrigins, primary, {
                        participant: this.options.participant,
                        runLocalOnly: this.options.runLocalOnly
                    })
                }
                case 'retrieve': {
                    const activity = context.operation()
                    try {
                        const leaf = await retrieveIdentity(context, seed, request)
                        if (leaf) return [leaf]
                        const leaves = []
                        const payload = { execute: `${seed}.read` }
                        await find(context, { seed, request: payload, scope: context.getPrimaryBranch(payload, false),
                            uuid: request.uuid, predicates: request.query ? [request.query] : undefined,
                            activity, residentChecked: true, visit: leaf => { leaves.push(leaf) } })
                        return leaves
                    }
                    finally { await activity.release() }
                }
                case 'hasSeed': return await context.hasSeed(request)
                case 'configure': {
                    await context.configureSeeds(seeds)
                    this.#treeLayouts.set(tree, layout)
                    return
                }
                case 'occupied': return context.pendingIndexCount > 0 || tree.active > 1 || context.leafCount > 0 ||
                    tree.config.indexes.some(index => index.key === '_tree' && index.count > 0)
                default: throw new Error(`Unsupported Tree operation: ${operation}`)
            }
        } finally { tree.active--; if (treeContexts.has(tree)) this.#idle(entry, tree) }
    }

    async initializeOrganization(entry, config, { path, treeOptions, guard } = {}) {
        const persistence = this.options.persistence ?? emptyPersistence
        const stored = await persistence.execute({ operation: 'read', structured: true, kind: 'sprouts', organizationId: entry.uuid, seed: entry.uuid, uuid: entry.uuid, path })
        const restore = data => {
            const value = data.seeds
            entry.bytes = data.bytes
            entry.created = data.created
            entry.updated = data.updated
            if (!isRecord(value))
                throw new Error(`Invalid persisted seeds for ${entry.uuid}`)
            return normalizeSeeds(value)
        }
        let seeds
        if (stored !== undefined) seeds = restore(stored)
        else {
            seeds = normalizeSeeds(config.seeds)
            entry.created = { on: Date.now() }
            entry.seeds = seeds
            entry.path = path
            this.#save(entry)
        }
        Object.assign(entry, {
            path, treeOptions, seeds, schema: seedSchema(seeds),
            seedPaths: new Map(), seedLayouts: new Map(), resolving: new Map()
        })
        const seedsApi = Object.freeze({
            get: name => {
                const seeds = this.organizations.get(entry.uuid)?.seeds ?? entry.seeds
                return structuredClone(name === undefined ? seeds : seeds[name])
            },
            execute: request => {
                const operation = () => this.#setSeeds(entry, request)
                return guard ? guard(operation) : operation()
            }
        })
        const db = Object.freeze({
            seeds: seedsApi,
            execute: payload => {
                const operation = () => this.executeRequest(entry, payload)
                return guard ? guard(operation) : operation()
            }
        })
        return { uuid: entry.uuid, storage: undefined, db, get seeds() { return seedsApi.get() } }
    }

    #save(entry, origin) {
        const persistence = this.options.persistence ?? emptyPersistence
        const request = { operation: 'write', kind: 'sprouts', organizationId: entry.uuid, seed: entry.uuid, uuid: entry.uuid, path: entry.path, data: entry, ...origin }
        persistence.execute(request)?.catch?.(() => {})
    }

    #setSeeds(entry, request) {
        return this.#acquireOrganization(entry, current => this.#updateSeeds(current, request))
    }

    async #updateSeeds(entry, { operation, path, data, serverId, workerId } = {}) {
        if (operation !== 'set') throw new TypeError(`Unsupported seeds operation: ${operation}`)
        if (path !== undefined && typeof path !== 'string') throw new TypeError('Seed path must be a string')
        const previousSeeds = entry.seeds
        const next = structuredClone(previousSeeds)
        if (path !== undefined) {
            if (!path || path.includes('.')) throw new Error('Seed path must be a seed name')
            if (data === undefined) delete next[path]
            else next[path] = data
        }
        const seeds = normalizeSeeds(path === undefined ? data : next)
        const schema = seedSchema(seeds)
        const nodeFor = name => {
            const path = [name]
            let parent = seeds[name]?.parent
            while (parent !== undefined) {
                path.unshift(parent)
                parent = seeds[parent].parent
            }
            let node = schema
            for (const seed of path) node = node[seed]
            return node
        }
        const entries = await this.#allTreeEntries(entry)
        for (const { primary, seedName, logicalSeeds, parentUuid } of entries) {
            const oldConfig = this.#treeConfiguration(entry, seedName, logicalSeeds, parentUuid)
            if (!seeds[seedName]) {
                if (await this.#executeTree(entry, { operation: 'hasSeed', uuid: oldConfig.uuid, logicalSeeds, config: oldConfig, request: seedName }))
                    throw new Error('Cannot remove an occupied seed')
                continue
            }
            const newSeedConfig = seeds[seedName].parent === undefined
                ? { [seedName]: nodeFor(seedName) }
                : nodeFor(seeds[seedName].parent)
            const previousLayout = this.#seedLayout(entry, seedName).seeds
            for (const [name, definition] of Object.entries(previousLayout)) {
                const replacement = newSeedConfig[name]
                const sameStructure = replacement !== undefined && Boolean(Object.keys(definition).length) === Boolean(Object.keys(replacement).length)
                const changedLink = previousSeeds[name]?.parent !== seeds[name]?.parent
                if ((sameStructure && !changedLink) ||
                    !await this.#executeTree(entry, { operation: 'hasSeed', uuid: oldConfig.uuid, logicalSeeds, config: oldConfig, request: name })) continue
                throw new Error('Cannot remove or change the structure of an occupied seed')
            }
        }
        entry.seeds = seeds
        entry.updated = { on: Date.now() }
        touchRevision(entry.seeds)
        entry.schema = schema
        entry.seedPaths.clear()
        entry.seedLayouts.clear()
        this.#save(entry, { serverId, workerId })
        const trees = new Map()
        for (const treeEntry of entries) {
            const { primary } = treeEntry
            let tree = trees.get(primary)
            if (!tree) trees.set(primary, tree = [])
            tree.push(treeEntry)
        }
        for (const [primary, treeEntries] of trees) {
            const active = treeEntries.filter(({ seedName }) => seeds[seedName])
            if (!active.length) {
                await this.#executeTree(entry, { operation: 'drop', uuid: primary })
                continue
            }
            const [{ seedName, logicalSeeds, parentUuid }, ...otherEntries] = active
            let config = this.#treeConfiguration(entry, seedName, logicalSeeds, parentUuid)
            let combinedSeeds = config.seeds
            for (const current of otherEntries) {
                const next = this.#treeConfiguration(entry, current.seedName, current.logicalSeeds, current.parentUuid)
                combinedSeeds = mergeSeedLayouts(combinedSeeds, next.seeds)
            }
            config = { ...config, seeds: combinedSeeds }
            await this.#executeTree(entry, { operation: 'configure', uuid: primary, logicalSeeds, config, seeds: combinedSeeds })
        }
        return structuredClone(path === undefined ? entry.seeds : entry.seeds[path])
    }

    #treeLayout(entry, seedName, logicalSeeds = {}, referenceName) {
        const seed = entry.seeds[seedName]
        if (!seed) throw new Error(`Seed is not configured: ${seedName}`)
        const path = this.#seedPath(entry, seedName)
        const persistenceSeeds = this.#treeScope(entry, seedName, logicalSeeds)
        const key = name => JSON.stringify([name, persistenceSeeds, referenceName])
        let layout = entry.seedLayouts.get(key(seedName))
        if (layout) return layout
        const names = path.length < 3 ? [seedName] : Object.keys(entry.seeds).filter(name => {
            const candidate = this.#seedPath(entry, name)
            if (candidate.length < 3 || !candidate.slice(0, 3).every((part, index) => part === path[index])) return false
            if (name === seedName) return true
            if (path.length === 3) return referenceName === path[2] && candidate.length > 3
            if (candidate.length === 3) return logicalSeeds[path[2]] === path[2]
            return candidate.length > 3
        })
        let seeds = {}
        for (const name of names) {
            seeds = mergeSeedLayouts(seeds, this.#seedLayout(entry, name).seeds)
        }
        for (const name of names)
            entry.seedLayouts.set(key(name), { seeds, parent: entry.seeds[name].parent })
        layout = entry.seedLayouts.get(key(seedName))
        return layout
    }

    #seedLayout(entry, seedName) {
        const seed = entry.seeds[seedName]
        if (!seed) throw new Error(`Seed is not configured: ${seedName}`)
        const parent = seed.parent
        const seeds = parent === undefined
            ? { [seedName]: this.#seedNode(entry, seedName) }
            : this.#seedNode(entry, parent)
        return { seeds, parent }
    }

    #treeScope(entry, seedName, logicalSeeds = {}) {
        const dimensions = ['storage', 'database', 'array']
        const path = this.#seedPath(entry, seedName)
        return Object.fromEntries(dimensions.slice(0, Math.min(path.length, dimensions.length)).map((dimension, index) => {
            const name = path[index]
            return [dimension, logicalSeeds[name] ?? name]
        }))
    }

    #treeConfiguration(entry, seedName, logicalSeeds = {}, parentUuid, referenceName) {
        const persistenceSeeds = this.#treeScope(entry, seedName, logicalSeeds)
        const { seeds, parent } = this.#treeLayout(entry, seedName, logicalSeeds, referenceName)
        const uuid = persistencePath({ operation: 'read', kind: 'sprout', organizationId: entry.uuid ?? 'standalone', seeds: persistenceSeeds })
        return { ...entry.treeOptions, uuid, seeds, persistenceSeeds,
            ...(parent === undefined ? {} : { parent: parentUuid }) }
    }

    #run(entry, primary, request, seed = String(request.execute ?? '').split('.')[0], evaluationPayload = request,
        readOrigins) {
        const { uuid, seeds: logicalSeeds, indexDefinitions, config } = primary
        return this.#executeTree(entry, { operation: 'execute', uuid, seed, request, logicalSeeds, config,
            indexDefinitions, evaluationPayload, readOrigins, primary })
    }

    #seedPath(entry, target) {
        const existing = entry.seedPaths.get(target)
        if (existing) return existing
        if (!entry.seeds[target]) throw new Error(`Seed is not configured: ${target}`)
        const path = [target]
        let parent = entry.seeds[target].parent
        while (parent !== undefined) {
            path.unshift(parent)
            parent = entry.seeds[parent].parent
        }
        entry.seedPaths.set(target, path)
        return path
    }

    #seedNode(entry, name) {
        let node = entry.schema
        for (const seed of this.#seedPath(entry, name)) node = node?.[seed]
        return node
    }

    async #findPrimaries(entry, payload, target, create, evaluationPayload) {
        const path = this.#seedPath(entry, target)
        const first = this.#treeConfiguration(entry, path[0])
        let primaries = [{ uuid: first.uuid, seeds: {}, config: first }]
        for (let depth = 0; depth < path.length - 1; depth++) {
            const seed = path[depth]
            const ref = reference(payload, seed)
            if (!ref && create) throw new Error('Missing seed reference')
            let next
            for (const { uuid: primary, seeds, indexDefinitions, config } of primaries) {
                const treeConfig = ref?.name
                    ? this.#treeConfiguration(entry, seed, seeds, config?.parent, ref.name)
                    : config
                let leaves = []
                if (ref?.name) {
                    leaves = await this.#executeTree(entry, { operation: 'retrieve', uuid: primary, seed, logicalSeeds: seeds, config: treeConfig, request: { query: { name: ref.name } } })
                    if (leaves.length > 1) throw new Error(`Conflicting structural identity: ${seed}/${ref.name}`)
                } else if (!ref) {
                    const found = await this.#run(entry, { uuid: primary, seeds, indexDefinitions, config: treeConfig }, { execute: `${seed}.read`, filter: { query: {}, limit: 0 } })
                    if (!found.success) throw new Error(found.error.join(', '))
                    leaves = found[seed]
                }
                if (!leaves.length && ref?.uuid) {
                    const found = await this.#run(entry, { uuid: primary, seeds, indexDefinitions, config: treeConfig }, { execute: `${seed}.read`, [seed]: { uuid: ref.uuid } })
                    if (!found.success) throw new Error(found.error.join(', '))
                    leaves = found[seed]
                }
                if (!leaves.length && create && ref?.name) {
                    const key = JSON.stringify([primary, seed, ref.name])
                    let pending = entry.resolving.get(key)
                    if (!pending) {
                        pending = (async () => {
                            // Another request may have created this seed after this request's first lookup.
                            const existing = await this.#run(entry, { uuid: primary, seeds, indexDefinitions, config: treeConfig }, { execute: `${seed}.read`, [seed]: { name: ref.name } }, seed)
                            if (!existing.success) throw new Error(existing.error.join(', '))
                            if (existing[seed].length > 1) throw new Error(`Conflicting structural identity: ${seed}/${ref.name}`)
                            if (existing[seed].length) return existing[seed]
                            const result = await this.#run(entry, { uuid: primary, seeds, indexDefinitions, config: treeConfig }, { execute: `${seed}.create`, [seed]: { name: ref.name }, serverId: payload.serverId, workerId: payload.workerId,
                                by: payload.by, userId: payload.userId, clientId: payload.clientId })
                            if (!result.success) throw new Error(result.error.join(', '))
                            return result[seed]
                        })()
                        entry.resolving.set(key, pending)
                    }
                    try { leaves = await pending } finally { if (entry.resolving.get(key) === pending) entry.resolving.delete(key) }
                }
                if (!leaves.length && create) throw new Error(`Seed leaf not found: ${seed}`)
                next ??= []
                const validating = payload.execute.endsWith('.create') || payload.execute.endsWith('.update')
                const resolved = validating
                    ? (await this.#finishRead(entry, { success: true, [seed]: [...leaves] }, seed,
                        evaluationPayload))[seed]
                    : leaves
                for (let i = 0; i < leaves.length; i++) {
                    const leaf = leaves[i]
                    const logicalSeeds = { ...seeds, [seed]: leaf.name }
                    const child = this.#treeConfiguration(entry, path[depth + 1], logicalSeeds, leaf.uuid)
                    next.push({ uuid: child.uuid, config: child, parentUuid: leaf.uuid, seeds: logicalSeeds,
                        indexDefinitions: validating ? resolved[i].indexes : undefined })
                }
            }
            if (next) primaries = next
        }
        return primaries
    }

    async #allTreeEntries(entry) {
        const entries = []
        const visit = async (seedName, logicalSeeds = {}, parentUuid) => {
            const config = this.#treeConfiguration(entry, seedName, logicalSeeds, parentUuid)
            const primary = config.uuid
            entries.push({ seedName, primary, logicalSeeds, parentUuid })
            const result = await this.#run(entry, { uuid: primary, seeds: logicalSeeds, parentUuid, config }, { execute: `${seedName}.read`, filter: { query: {}, limit: 0 } })
            if (!result.success) throw new Error(result.error.join(', '))
            const children = Object.entries(entry.seeds).filter(([, seed]) => seed.parent === seedName)
            const leaves = result[seedName]
            for (const leaf of leaves) for (const [child] of children)
                await visit(child, { ...logicalSeeds, [seedName]: leaf.name }, leaf.uuid)
        }
        for (const [name, seed] of Object.entries(entry.seeds))
            if (seed.parent === undefined) await visit(name)
        return entries
    }

    async #acquireOrganization(entry, operation) {
        while (this.organizations.get(entry.uuid) !== entry || !entry.organization)
            entry = await this.getOrganization(entry.uuid, entry.initialize)
        return this.#withOrganization(entry, () => operation(entry))
    }

    executeRequest(entry, payload = {}, evaluationPayload = payload, onClientAccess) {
        if (payload.filter?.position === undefined || payload.filter.isFilter === false)
            return this.#acquireOrganization(entry, current => this.#executeRequest(current, payload, evaluationPayload, onClientAccess))
        return this.#acquireOrganization(entry, async current => {
            const [seed, operation] = String(payload.execute ?? '').split('.')
            try {
                const position = positionRead(payload.filter, operation)
                const filter = { ...payload.filter }
                delete filter.position
                delete filter.key
                const response = await this.#executeRequest(current, { ...payload, filter }, payload, onClientAccess)
                return copyMutationOutcomes(response, positionResponse(response, seed, payload.filter, position))
            } catch (error) { return { ...payload, success: false, error: [error.message] } }
        })
    }

    async #finishRead(entry, response, target, evaluationPayload, project, filter, originalQuery, sliceUpdate, byteModifiers,
        primaries, readOrigins) {
        if (!response.success) return response
        const retrievals = byteModifiers?.size ? new Map() : undefined
        for (let i = 0; i < response[target].length; i++) {
            const leaf = response[target][i]
            const owner = readOrigins?.get(leaf)
            const paths = getEvaluationPaths(leaf) ?? []
            let object = leaf
            let detached = false
            if (paths.length) {
                object = structuredClone(leaf)
                detached = true
                object = await resolveValues(object, paths, evaluationPayload)
            } else if ((sliceUpdate && filter?.evaluate === undefined) || byteModifiers?.size) {
                object = structuredClone(leaf)
                detached = true
            }
            if (sliceUpdate && createUpdate(object, sliceUpdate) === false)
                throw new Error('Invalid read $slice')
            object = project ? project(object) : object
            if (primaries) {
                const primary = owner?.primary ?? (primaries.length === 1 ? primaries[0] : undefined)
                if (!primary) throw new Error('Could not resolve the owning array for binary read')
                const bytes = byteModifiers?.size ? readBytesTargets(object, byteModifiers) : undefined
                const occurrences = byteModifiers?.size ? [] : undefined
                const references = byteModifiers?.size ? binaryReferences(object, occurrences) : undefined
                const normalized = readObjectBinaries(object, this.options.persistence ?? emptyPersistence, {
                    organizationId: entry.uuid ?? 'standalone', seeds: primary.seeds
                }, owner?.source ?? leaf, [], references, bytes, occurrences, retrievals)
                if (normalized) object = applicationResponse(object, await normalized, detached)
            }
            response[target][i] = object
        }
        if (project && response.filter) response.filter.key = filter.key
        if (originalQuery !== undefined && response.filter) response.filter.query = originalQuery
        return response
    }

    #notifyClientAccess(callback, payload, target, operation, primaries, response, originalPayload = payload) {
        const outcomes = operation === 'read' ? undefined : mutationOutcomes.get(response) ?? []
        if (typeof callback !== 'function' || originalPayload.filter?.position !== undefined ||
            (operation === 'read' ? !response?.success : !response?.success && !outcomes.length)) return
        const addresses = new Map()
        const addAddress = address => {
            if (address) addresses.set(JSON.stringify(address), address)
        }
        const primaryFor = leaf => primaries.find(primary => primary.parentUuid === leaf?.parent) ?? primaries[0]
        const addLeaf = leaf => {
            const primary = primaryFor(leaf)
            if (!primary || leaf?.uuid === undefined) return
            addAddress(clientAddress(target, primary.seeds, leaf.uuid))
            const parentSeed = clientParentSeed[target]
            if (parentSeed && leaf.parent !== undefined)
                addAddress(clientAddress(parentSeed, primary.seeds, leaf.parent))
        }

        if (operation === 'read') {
            for (const leaf of response[target] ?? []) addLeaf(leaf)
        } else {
            outcomes.forEach((outcome, index) => {
                if (outcome.operation === 'create' || outcome.operation === 'upsert-create') {
                    const leaf = outcome.record ?? response[target]?.[index]
                    const primary = primaryFor(leaf)
                    if (primary) addAddress(clientAddress(target, primary.seeds))
                } else {
                    const leaf = outcome.record ?? response[target]?.[index] ?? outcome.mutation
                    if (leaf?.uuid !== undefined) {
                        const primary = primaryFor(leaf)
                        if (primary) addAddress(clientAddress(target, primary.seeds, leaf.uuid))
                    }
                }
            })
        }
        if (addresses.size) callback(payload, [...addresses.values()])
    }

    async #executeRequest(entry, payload, evaluationPayload = payload, onClientAccess) {
        const [target, operation] = String(payload.execute ?? '').split('.')
        const filter = payload.filter?.isFilter === false ? undefined : payload.filter
        const start = filter?.startingIndex ?? filter?.index ?? 0
        const limit = filter ? filter.limit ?? 50 : 0
        const empty = () => {
            const response = {
                ...payload, [target]: [], success: true,
                ...(filter ? { filter: { ...filter, startingIndex: start, index: start, limit, count: 0 } } : {})
            }
            if (operation !== 'read') mutationOutcomes.set(response, [])
            return response
        }
        try {
            if (!['create', 'read', 'update', 'delete'].includes(operation)) throw new Error(`Unsupported CRUD operation: ${payload.execute}`)
            if (filter && (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(limit) || limit < 0)) throw new Error('invalid pagination')
            if (operation === 'create' && filter) throw new Error('Filters are not supported for create')
            if (filter?.evaluate !== undefined && operation !== 'read')
                throw new Error('Filter evaluation is only supported for reads')
            validateQuery(filter?.query)
            const project = operation === 'read' && filter?.key != null ? compileKey(filter.key) : undefined
            const normalizedQuery = operation === 'read' && filter?.query !== undefined
                ? normalizeReadSliceQuery(filter.query) : undefined
            const byteModifiers = normalizedQuery?.bytes.size ? normalizedQuery.bytes : undefined
            const sliceUpdate = normalizedQuery?.slices.size
                ? { $slice: Object.fromEntries(normalizedQuery.slices) } : undefined
            const readFilter = normalizedQuery?.slices.size || byteModifiers?.size
                ? { ...filter, query: normalizedQuery.query } : filter
            const readPayload = project || normalizedQuery?.slices.size || byteModifiers?.size
                ? { ...payload, filter: { ...readFilter, ...(project ? { key: undefined } : {}) } } : payload
            const finishRead = (response, readOrigins) => {
                if (readOrigins) {
                    const selected = new Set(response[target] ?? [])
                    for (const record of readOrigins.keys()) if (!selected.has(record)) readOrigins.delete(record)
                }
                return this.#finishRead(entry, response, target, evaluationPayload, project, filter,
                    normalizedQuery?.slices.size || byteModifiers?.size ? filter.query : undefined, sliceUpdate, byteModifiers,
                    primaries, readOrigins)
            }
            const create = operation === 'create' || payload.upsert === true
            const primaries = await this.#findPrimaries(entry, payload, target, create, evaluationPayload)
            if (!primaries.length) return empty()
            const readOrigins = operation === 'read' && (primaries.length > 1 || filter?.evaluate !== undefined)
                ? new Map() : undefined
            if (operation === 'read' && !payload.upsert && primaries.length === 1) {
                const response = await this.#run(entry, primaries[0], readPayload, target, evaluationPayload, readOrigins)
                this.#notifyClientAccess(onClientAccess, payload, target, operation, primaries, response, evaluationPayload)
                return await finishRead(response, readOrigins)
            }
            const inputs = payload[target] === undefined ? [] : Array.isArray(payload[target]) ? payload[target] : [payload[target]]
            let response
            if (primaries.length === 1) {
                const primary = primaries[0]
                if (operation === 'delete' && Object.values(entry.seeds).some(seed => seed.parent === target)) {
                    const selected = await this.#run(entry, primary, { ...payload, execute: `${target}.read` })
                    if (!selected.success) return selected
                    for (const leaf of selected[target]) await this.#assertRemovable(entry, leaf, primary.seeds)
                    response = await this.#run(entry, primary, { ...payload, filter: undefined, [target]: selected[target].map(({ uuid }) => ({ uuid })) })
                    if (selected.filter) response.filter = selected.filter
                } else response = await this.#run(entry, primary, operation === 'read' ? readPayload : payload,
                    target, evaluationPayload, readOrigins)
            }
            else {
                // An organization-wide request combines independent table results.
                if (!filter && !inputs.length) return empty()
                let selected = []
                const evaluating = operation === 'read' && filter?.evaluate !== undefined
                const results = await Promise.all(primaries.map(id => this.#run(entry, id, { ...readPayload,
                    execute: `${target}.read`, filter: { ...readFilter, key: undefined, ...(evaluating ? { sort: [], group: undefined } : { evaluate: undefined }), startingIndex: 0, index: 0, limit: 0 } },
                target, evaluationPayload, readOrigins)))
                for (const result of results) {
                    if (!result.success) return result
                    selected.push(...result[target])
                }
                if (filter?.sort?.length) sortData(selected, [...filter.sort, { key: 'uuid', direction: 'asc' }])
                if (evaluating && filter.group != null) selected = groupData(selected, filter.group)
                const page = selected.slice(start, limit ? start + limit : undefined)
                response = empty()
                const outcomes = []
                if (filter) {
                    response.filter.count = selected.length
                    response.filter.index = start + page.length
                }
                for (const leaf of page) {
                    if (operation === 'read') response[target].push(leaf)
                    else {
                        const primary = primaries.find(primary => primary.parentUuid === leaf.parent)
                        if (operation === 'delete') await this.#assertRemovable(entry, leaf, primary.seeds)
                        const original = inputs.find(value => value.uuid === leaf.uuid) ?? inputs[0] ?? {}
                        const result = await this.#run(entry, primary, { ...payload, filter: undefined, [target]: { ...original, uuid: leaf.uuid } })
                        if (!result.success) {
                            mutationOutcomes.set(result, [...outcomes, ...(mutationOutcomes.get(result) ?? [])])
                            return result
                        }
                        outcomes.push(...(mutationOutcomes.get(result) ?? []))
                        response[target].push(...result[target])
                        if (result.$update) (response.$update ??= []).push(...result.$update)
                    }
                }
                if (operation !== 'read') mutationOutcomes.set(response, outcomes)
            }
            if (response.success && operation === 'delete') for (const leaf of response[target]) {
                const child = Object.entries(entry.seeds).find(([, seed]) => seed.parent === target)?.[0]
                if (child) {
                    const primary = primaries.find(primary => primary.parentUuid === leaf.parent)
                    const logicalSeeds = { ...primary.seeds, [target]: leaf.name }
                    const config = this.#treeConfiguration(entry, child, logicalSeeds, leaf.uuid)
                    await this.#executeTree(entry, { operation: 'drop', uuid: config.uuid })
                }
            }
            this.#notifyClientAccess(onClientAccess, payload, target, operation, primaries, response, evaluationPayload)
            return operation === 'read' ? await finishRead(response, readOrigins) : response
        } catch (error) { return { ...payload, success: false, error: [error.message] } }
    }

    async #assertRemovable(entry, leaf, seeds) {
        const seed = entry.seeds[leaf._tree]
        if (!seed) return
        const children = Object.entries(entry.seeds).filter(([, child]) => child.parent === leaf._tree)
        const logicalSeeds = { ...seeds, [leaf._tree]: leaf.name }
        for (const [name] of children) {
            const config = this.#treeConfiguration(entry, name, logicalSeeds, leaf.uuid)
            const result = await this.#run(entry, { uuid: config.uuid, seeds: logicalSeeds, parentUuid: leaf.uuid, config }, { execute: `${name}.read`, filter: { query: {}, limit: 0 } })
            if (!result.success) throw new Error(result.error.join(', '))
            if (result[name].length) throw new Error('Cannot delete a seed that still has child leaves')
        }
        if (children.length) {
            const config = this.#treeConfiguration(entry, children[0][0], logicalSeeds, leaf.uuid)
            if (await this.#executeTree(entry, { operation: 'occupied', uuid: config.uuid, logicalSeeds, config }))
            throw new Error('Cannot delete a seed that still has child leaves')
        }
    }

    async close(organizationId) {
        const pending = []
        for (const [id, entry] of this.organizations) {
            if (organizationId !== undefined && id !== organizationId) continue
            if (!entry.eviction) {
                let resolve, reject
                const promise = new Promise((done, fail) => { resolve = done; reject = fail })
                entry.eviction = { promise, resolve, reject }
            }
            pending.push(entry.eviction.promise)
            for (const tree of entry.trees.values()) {
                const error = treeContexts.get(tree)?.indexError
                if (error) entry.eviction.reject(error)
                else this.#drop(entry, tree)
            }
            this.#evict(entry)
        }
        await Promise.all(pending)
        return { success: true }
    }
}
