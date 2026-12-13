import execute from './execute.js'
import planner from '../planner.js'
import { treeContexts } from './context.js'
import { Leaves, updateLeaf } from './leaves.js'
import { BranchStorage } from './branches.js'
import { createManager } from '../manager.js'
import { executePersistence, emptyPersistence, queuedPersistence } from '../../persistence/index.js'

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
/**
 * Standalone tree engine. Storage is injected; this module has no Node or
 * browser imports. CRUD/query planning can consume the branch and range APIs.
 */
export class Tree {
    #database
    #manager
    #branches
    #size = 1024
    #leafSize = 1024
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
        if (!isRecord(options) || !isRecord(options.roots))
            throw new TypeError('Tree.init requires a configuration with roots')
        const size = options.size ?? 1024
        this.#size = size
        this.#leafSize = options.leafSize ?? size
        this.uuid = options.uuid
        this.path = options.path ?? options.basePath ?? options.directory
        if (typeof this.uuid !== 'string' || !this.uuid) throw new TypeError('Tree.init requires a primary branch UUID')
        const stored = this.#persistence ? await executePersistence(this, { operation: 'read', kind: 'root' }) : undefined
        const config = stored === undefined ? structuredClone(options) : JSON.parse(stored)
        if (!isRecord(config) || !isRecord(config.roots) || config.uuid !== this.uuid)
            throw new Error(`Invalid persisted tree configuration: ${this.uuid}`)
        config.indexes ??= []
        this.#database = {
            config,
            leaves: new Map(),
            tree: new Map()
        }
        if (this.#persistence) this.#attachStorage()
        this.#manager = await createManager({
            db: this.#database,
            owner: this,
            size: this.#size,
            leafSize: this.#leafSize,
            onIdle: () => this.#onIndexed?.()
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
            get canHarvest() { return !tree.active && !tree.#manager.pendingIndex.size },
            get canDrop() { return !tree.active && !tree.#manager.pendingIndex.size && !queuedPersistence(tree) },
            get diskFirst() { return tree.#diskFirst },
            get leafCount() { return tree.#database.leaves.size },
            referenceLeaf: uuid => Map.prototype.get.call(tree.#database.leaves, uuid) ?? tree.#database.deleted.get(uuid),
            set onIndexed(callback) { tree.#onIndexed = callback },
            operation: this.#manager.operation,
            matchesRoots: roots => JSON.stringify(tree.#database.config.roots) === JSON.stringify(roots),
            configureRoots: this.#manager.configureRoots,
            hasRoot: this.#manager.hasRoot,
            get planner() { return tree.planner },
            get pendingIndexCount() { return tree.#manager.pendingIndex.size },
            get pendingPersistenceCount() { return queuedPersistence(tree) },
            getPrimaryBranch: this.#getPrimaryBranch.bind(this),
            range: this.#range.bind(this),
            rangeLeaves: this.#rangeLeaves.bind(this),
            visitRange: this.#manager.visitRange,
            visitRanges: this.#manager.visitRanges,
            visitLeaves: this.#manager.visitLeaves,
            getLeaves: this.#manager.getLeaves,
            getLeaf: this.#manager.getLeaf,
            findRoot: this.#manager.findRoot,
            listRoots: this.#manager.listRoots,
            createLeaf: this.#manager.create,
            createLeaves: this.#manager.createMany,
            matchesRoot: this.#manager.matchesRoot,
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
        if (resource && (typeof resource.execute !== 'function' || !(resource.queue instanceof Map) || typeof resource.pendingCount !== 'function' || typeof resource.pendingResource !== 'function'))
            throw new TypeError('Tree persistence must expose execute(request), a queue Map, pendingCount(request) and pendingResource(request)')
        this.#persistence = resource || undefined
        if (this.#persistence && this.#manager && !this.#database.local) this.#attachStorage()
    }

    #attachStorage() {
        const local = new BranchStorage(executePersistence.bind(null, this), undefined, {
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

    /** Resolve serialized persistence contents without hydrating cold resources. */
    residentResource({ kind, uuid, primary, organizationId, path, confirmed, revision, readiness }) {
        if (primary !== this.uuid || organizationId !== (this.organizationId ?? this.uuid) ||
            path !== this.path) return undefined
        if (readiness) {
            if (kind !== 'leaf' || revision === undefined) return true
            const leaf = this.#database.deleted?.get(uuid) ?? Map.prototype.get.call(this.#database.leaves, uuid)
            return leaf === undefined || leaf[Symbol.for('cocreate.db.resourceRevision')] === revision
        }
        if (confirmed && kind !== 'leaf') return undefined
        if (kind === 'root' && uuid === this.uuid) return JSON.stringify(this.#database.config)
        if (kind === 'leaf') {
            if (this.#database.deleted?.has(uuid)) return undefined
            const leaf = Map.prototype.get.call(this.#database.leaves, uuid)
            if (leaf === undefined) return undefined
            if (confirmed && (revision === undefined || leaf[Symbol.for('cocreate.db.resourceRevision')] !== revision)) return undefined
            return JSON.stringify({ object: leaf })
        }
        if (kind === 'branch') {
            const branch = this.#database.local?.resident.get(uuid)
            if (branch && !this.#database.local.pendingDiscards.has(uuid)) return branch.getFile().content
        }
        return undefined
    }

    get config() { return structuredClone({ ...this.#database.config, size: this.#size, leafSize: this.#leafSize, diskFirst: this.#diskFirst }) }

    /** Resolve the index-bearing branch for the configured root in a CRUD payload. */
    #getPrimaryBranch(payload = {}, includeBranches = true) {
        const target = String(payload.execute ?? '').split('.')[0]
        if (!target) throw new Error('A CRUD execute operation is required to resolve the primary branch')
        if (!Object.hasOwn(this.#database.config.roots, target)) throw new Error(`Root is not configured: ${target}`)
        return { target, parent: { uuid: this.uuid }, missing: false, fields: this.#manager.getRootBranchRefs(includeBranches || this.planner !== planner) }
    }

    /** Resolve a branch UUID across the configured field/type indexes. */
    async #getBranch(uuid) {
        if (typeof uuid !== 'string' || !uuid) throw new TypeError('Branch UUID is required')
        for (const types of this.#database.tree.values()) {
            for (const index of types.values()) {
                const branch = await index.findUuidDeep(uuid)
                if (branch) return index.reference(branch)
            }
        }
        return undefined
    }

    /** Stream index entries in an inclusive value range without materializing them. */
    async *#range(key, type, { min, max, branchUuid } = {}) {
        const index = this.#database.tree.get(key)?.get(type)
        if (!index) return
        const branch = branchUuid ? await index.findUuid(branchUuid) : index.rootBranch
        if (!branch) return
        yield* index.scan(min, max, branch)
    }

    /** Read-only range stream. Use visitRange when the callback may mutate leaves. */
    async *#rangeLeaves(key, type, range = {}) {
        for await (const entry of this.#range(key, type, range)) {
            const leaf = await this.#manager.getLeaf(entry.uuid)
            if (leaf) yield leaf
        }
    }

    async #updateLeaf(uuid, patch) {
        const leaf = await this.#database.leaves.get(uuid)
        if (!leaf) return undefined
        return updateLeaf(leaf, patch)
    }

    async #removeLeaf(uuid) {
        const leaf = await this.#database.leaves.get(uuid)
        if (!leaf) return false
        return this.#manager.remove(leaf)
    }

    async persist() {
        if (!this.#persistence) return { success: false, skipped: true }
        if (typeof this.#persistence.persist !== 'function') return { success: true, skipped: true }
        return this.#persistence.persist()
    }

}

export default Tree
