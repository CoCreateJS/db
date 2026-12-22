import execute from './execute.js'
import planner from '../planner.js'
import { treeContexts } from './context.js'
import { Leaves, updateLeaf, type } from './leaves.js'
import { BranchStorage, compare } from './branches.js'
import { createManager, attachDirectory } from '../manager.js'
import { emptyPersistence } from '../../persistence/index.js'

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
/**
 * Standalone tree engine. Storage is injected; this module has no Node or
 * browser imports. CRUD/query planning can consume the branch and range APIs.
 */
export class Tree {
    #database
    #manager
    #branches
    #onIndexed
    constructor() {
        this.#database = {
            config: {},
            leaves: new Map(),
            tree: new Map()
        }
        this.uuid = undefined
        this.organizationId = undefined
        this.weight = 0
        this.active = 0
        this.#diskFirst = false
        this.#branches = Object.freeze({ get: this.#getBranch.bind(this) })
        this.leaves = Object.freeze({
            get: uuid => this.#manager.getLeaf(uuid),
            has: async uuid => this.#manager
                ? await this.#manager.hasLeaf(uuid)
                : await this.#database.leaves.has(uuid)
        })
        this.execute = execute
        this.planner = planner
    }

    #initializing
    init(options = {}) {
        return this.#initializing ??= this.#initialize(options)
    }

    async #initialize(options) {
        if (!isRecord(options) || !isRecord(options.seeds))
            throw new TypeError('Tree.init requires a configuration with seeds')
        this.uuid = options.uuid
        this.path = options.path ?? options.basePath ?? options.directory
        if (typeof this.uuid !== 'string' || !this.uuid) throw new TypeError('Tree.init requires a Seed UUID')
        const stored = this.#persistence ? await this.persistence.execute({ operation: 'read', structured: true, kind: 'seed', organizationId: this.organizationId ?? this.uuid, seed: this.uuid, uuid: this.uuid, seeds: this.seeds, path: this.path }) : undefined
        const config = stored === undefined ? structuredClone(options) : stored
        if (!isRecord(config) || !isRecord(config.seeds) || config.uuid !== this.uuid)
            throw new Error(`Invalid persisted tree configuration: ${this.uuid}`)
        if (stored === undefined) config.created ??= { on: Date.now() }
        for (const [key, length] of [['branch', 1024], ['root', 5120]]) {
            const policy = { length, bytes: 0, ...config[key], ...options[key] }
            if (!Number.isSafeInteger(policy.length) || (policy.length !== 0 && policy.length < 2) || !Number.isSafeInteger(policy.bytes) || policy.bytes < 0 || (!policy.length && !policy.bytes)) throw new TypeError(`Invalid ${key} capacity`)
            config[key] = policy
        }
        delete config.size
        delete config.leafSize
        delete config.rootSize
        config.indexes ??= []
        this.#database = {
            config,
            leaves: new Map(),
            tree: new Map()
        }
        this.#database.populateRoot = this.#populateRoot.bind(this)
        if (this.#persistence) this.#attachStorage()
        this.#manager = await createManager({
            db: this.#database,
            owner: this,
            onIdle: error => this.#onIndexed?.(error)
        })
        this.leaves = Object.freeze({
            get: async uuid => {
                const activity = this.#manager.operation()
                try { return await this.#manager.getLeaf(uuid) } finally { await activity.release() }
            },
            has: uuid => this.#manager.hasLeaf(uuid)
        })
        this.close = this.#manager.close
        const tree = this
        treeContexts.set(this, {
            leaves: { get: this.#manager.getLeaf, has: this.#manager.hasLeaf },
            branches: this.#branches,
            unique: this.#unique.bind(this),
            isUnique: this.isUnique.bind(this),
            populateRoot: this.#populateRoot.bind(this),
            get canDrop() { return !tree.active && !tree.#manager.pendingIndex.size && !tree.#manager.indexError },
            get indexError() { return tree.#manager.indexError },
            get diskFirst() { return tree.#diskFirst },
            get leafCount() { return tree.#database.leaves.size },
            referenceLeaf: uuid => Map.prototype.get.call(tree.#database.leaves, uuid),
            set onIndexed(callback) { tree.#onIndexed = callback },
            operation: this.#manager.operation,
            awaitIndex: this.#manager.awaitIndex,
            matchesSeeds: seeds => JSON.stringify(tree.#database.config.seeds) === JSON.stringify(seeds),
            configureSeeds: this.#manager.configureSeeds,
            hasSeed: this.#manager.hasSeed,
            get planner() { return tree.planner },
            get pendingIndexCount() { return tree.#manager.pendingIndex.size },
            getPrimaryBranch: this.#getPrimaryBranch.bind(this),
            range: this.#range.bind(this),
            rangeLeaves: this.#rangeLeaves.bind(this),
            visitRange: this.#manager.visitRange,
            visitRanges: this.#manager.visitRanges,
            visitLeaves: this.#manager.visitLeaves,
            getLeaves: this.#manager.getLeaves,
            getLeaf: this.#manager.getLeaf,
            residentLeaves: this.#manager.residentLeaves,
            createLeaf: this.#manager.create,
            createLeaves: this.#manager.createMany,
            matchesSeed: this.#manager.matchesSeed,
            updateLeaf: this.#updateLeaf.bind(this),
            removeLeaf: this.#removeLeaf.bind(this),
        })
        if (options.diskFirst) this.setDiskFirst(true)
        if (this.#database.local) this.#database.local.resolveLeaf = async id => await this.#manager.getLeaf(id) ?? this.#database.deleted?.get(id)
        return this
    }

    #persistence

    get persistence() { return this.#persistence ?? emptyPersistence }
    set persistence(resource) {
        if (resource && (typeof resource.execute !== 'function'))
            throw new TypeError('Tree persistence must expose execute(request)')
        this.#persistence = resource || undefined
        if (this.#persistence && this.#manager && !this.#database.local) this.#attachStorage()
    }

    #attachStorage() {
        const local = new BranchStorage(request => this.persistence.execute({ structured: request.operation === 'read', organizationId: this.organizationId ?? this.uuid, seed: this.uuid, uuid: this.uuid, seeds: this.seeds, path: this.path, ...request }), undefined, {
            referenceLeaf: id => this.#database.leaves.reference(id) ?? this.#database.deleted?.get(id),
            resolveLeaf: async id => await this.#database.leaves.get(id) ?? this.#database.deleted?.get(id)
        })
        const previous = this.#database.leaves
        const leaves = new Leaves(local)
        leaves.restore = previous.restore
        leaves.belongs = previous.belongs
        leaves.deleted = this.#database.deleted
        for (const [uuid, leaf] of previous) leaves.set(uuid, leaf)
        this.#database.local = local
        this.#database.leaves = leaves
        if (this.#manager) {
            local.resolveLeaf = async id => await this.#manager.getLeaf(id) ?? this.#database.deleted?.get(id)
        }
    }

    #diskFirst

    /** Temporarily switch request handling to a disk-first lifecycle. */
    setDiskFirst(enabled) {
        if (enabled && !this.#persistence) throw new Error('Disk-first mode requires persistence')
        this.#diskFirst = Boolean(enabled)
        return this.#diskFirst
    }

    get config() { return structuredClone({ ...this.#database.config, diskFirst: this.#diskFirst }) }

    /** Resolve the index-bearing branch for the configured seed in a CRUD payload. */
    #getPrimaryBranch(payload = {}, includeBranches = true) {
        const target = String(payload.execute ?? '').split('.')[0]
        if (!target) throw new Error('A CRUD execute operation is required to resolve the primary branch')
        if (!Object.hasOwn(this.#database.config.seeds, target)) throw new Error(`Seed is not configured: ${target}`)
        return { target, parent: { uuid: this.uuid }, missing: false, fields: this.#manager.getRootRefs(includeBranches || this.planner !== planner) }
    }

    async #populateRoot(key, type) {
        const index = this.#database.tree.get(key)?.get(type)
        if (!index) return
        return attachDirectory(index)
    }

    async isUnique(unique, exclude) {
        const result = Object.create(null)
        for (const [key, value] of Object.entries(unique)) {
            const directory = await this.#populateRoot(key, type(value))
            result[key] = true
            if (!directory) continue
            for await (const reference of directory.select(value, value)) {
                const response = await this.persistence.isUnique?.({
                    organizationId: this.organizationId ?? this.uuid,
                    seed: this.uuid, uuid: reference.uuid, exclude
                }, { [key]: value })
                if (response?.[key] === false) {
                    result[key] = false
                    break
                }
                if (response?.[key] !== true) result[key] = null
            }
        }
        return result
    }

    /** Check a resident terminal branch without acquiring remote data. */
    #unique(branchUuid, unique) {
        const branch = this.#database.local?.resident.get(branchUuid)
        if (!branch || branch.onDisk || !branch.entries) return undefined
        const key = branch.tree.key
        if (!Object.hasOwn(unique, key)) return undefined
        const value = unique[key]
        return { [key]: !branch.entries.some(([indexed, entries]) =>
            entries.length && compare(indexed, value) === 0) }
    }

    /** Resolve a branch UUID across the configured field/type indexes. */
    async #getBranch(uuid) {
        if (typeof uuid !== 'string' || !uuid) throw new TypeError('Branch UUID is required')
        for (const types of this.#database.tree.values()) {
            for (const index of types.values()) {
                await attachDirectory(index)
                for (const reference of await index.directory.references())
                    if (reference.uuid === uuid) return reference
            }
        }
        return undefined
    }

    /** Stream index entries in an inclusive value range without materializing them. */
    async *#range(key, type, { min, max, branchUuid } = {}) {
        const index = this.#database.tree.get(key)?.get(type)
        if (!index) return
        await this.#populateRoot(key, type)
        const branch = branchUuid ? await index.directory.findTerminal(branchUuid, min, max) : undefined
        if (branchUuid && !branch) return
        yield* index.scan(min, max, branch)
    }

    /** Read-only range stream. Use visitRange when the callback may mutate leaves. */
    async *#rangeLeaves(key, type, range = {}) {
        for await (const entry of this.#range(key, type, range)) {
            const leaf = await this.#manager.getLeaf(entry.uuid)
            if (leaf) yield leaf
        }
    }

    async #updateLeaf(uuid, patch, origin) {
        const leaf = await this.#database.leaves.get(uuid)
        if (!leaf) return undefined
        return updateLeaf(leaf, patch, origin)
    }

    async #removeLeaf(uuid, origin) {
        const leaf = await this.#database.leaves.get(uuid)
        if (!leaf) return false
        return this.#manager.remove(leaf, origin)
    }

}

export default Tree
