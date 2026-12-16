import execute from './execute.js'
import RootBranch from './rootBranch.js'
import planner from '../planner.js'
import { treeContexts } from './context.js'
import { Leaves, updateLeaf } from './leaves.js'
import { BranchStorage } from './branches.js'
import { createManager } from '../manager.js'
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
    #size = 1024
    #leafSize = 1024
    #onIndexed
    constructor() {
        this.#database = {
            config: {},
            leaves: new Map(),
            tree: new Map(),
            rootBranch: new Map()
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
        const stored = this.#persistence ? await this.persistence.execute({ operation: 'read', kind: 'root', organizationId: this.organizationId ?? this.uuid, root: this.uuid, uuid: this.uuid, roots: this.roots, path: this.path }) : undefined
        const config = stored === undefined ? structuredClone(options) : JSON.parse(stored)
        if (!isRecord(config) || !isRecord(config.roots) || config.uuid !== this.uuid)
            throw new Error(`Invalid persisted tree configuration: ${this.uuid}`)
        if (stored === undefined) config.created ??= { on: Date.now() }
        config.indexes ??= []
        this.#database = {
            config,
            leaves: new Map(),
            tree: new Map(),
            rootBranch: new Map()
        }
        this.#database.populateRootBranch = this.#populateRootBranch.bind(this)
        if (this.#persistence) this.#attachStorage()
        this.#manager = await createManager({
            db: this.#database,
            owner: this,
            size: this.#size,
            leafSize: this.#leafSize,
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
            rootBranch: this.#getRootBranch.bind(this),
            populateRootBranch: this.#populateRootBranch.bind(this),
            get canDrop() { return !tree.active && !tree.#manager.pendingIndex.size && !tree.#manager.indexError },
            get indexError() { return tree.#manager.indexError },
            get diskFirst() { return tree.#diskFirst },
            get leafCount() { return tree.#database.leaves.size },
            referenceLeaf: uuid => Map.prototype.get.call(tree.#database.leaves, uuid),
            set onIndexed(callback) { tree.#onIndexed = callback },
            operation: this.#manager.operation,
            awaitIndex: this.#manager.awaitIndex,
            matchesRoots: roots => JSON.stringify(tree.#database.config.roots) === JSON.stringify(roots),
            configureRoots: this.#manager.configureRoots,
            hasRoot: this.#manager.hasRoot,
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
        if (resource && (typeof resource.execute !== 'function'))
            throw new TypeError('Tree persistence must expose execute(request)')
        this.#persistence = resource || undefined
        if (this.#persistence && this.#manager && !this.#database.local) this.#attachStorage()
    }

    #attachStorage() {
        const local = new BranchStorage(request => this.persistence.execute({ organizationId: this.organizationId ?? this.uuid, root: this.uuid, uuid: this.uuid, roots: this.roots, path: this.path, ...request }), undefined, {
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

    get config() { return structuredClone({ ...this.#database.config, size: this.#size, leafSize: this.#leafSize, diskFirst: this.#diskFirst }) }

    /** Resolve the index-bearing branch for the configured root in a CRUD payload. */
    #getPrimaryBranch(payload = {}, includeBranches = true) {
        const target = String(payload.execute ?? '').split('.')[0]
        if (!target) throw new Error('A CRUD execute operation is required to resolve the primary branch')
        if (!Object.hasOwn(this.#database.config.roots, target)) throw new Error(`Root is not configured: ${target}`)
        return { target, parent: { uuid: this.uuid }, missing: false, fields: this.#manager.getRootBranchRefs(includeBranches || this.planner !== planner) }
    }

    /** One root directory per field/type index. */
    #getRootBranch(key, type) {
        let types = this.#database.rootBranch.get(key)
        if (!types) this.#database.rootBranch.set(key, types = new Map())
        let rootBranch = types.get(type)
        if (!rootBranch) types.set(type, rootBranch = new RootBranch(this.#database.config.rootBranchSize ?? 5120))
        return rootBranch
    }

    /** Experimental directory population from the existing terminal branches. */
    async #populateRootBranch(key, type) {
        const index = this.#database.tree.get(key)?.get(type)
        if (!index) return
        await index.initialize()
        const existing = this.#database.rootBranch.get(key)?.get(type)
        if (existing?.source === index) {
            const changes = [...index.changedBranches]
            for (const node of changes) index.changedBranches.delete(node)
            for (const node of changes) {
                const previous = existing.references.get(node.uuid)
                if (previous) {
                    await existing.remove(previous)
                    existing.references.delete(node.uuid)
                    existing.terminals.delete(node.uuid)
                }
                if (!node.branches && node.length && (node.parent || node === index.rootBranch)) {
                    existing.references.set(node.uuid, await existing.addBranch(node))
                    existing.terminals.set(node.uuid, node)
                }
            }
            return existing
        }
        const directory = new RootBranch(this.#database.config.rootBranchSize ?? 5120)
        directory.source = index
        directory.changedBranches = undefined
        directory.references = new Map()
        directory.terminals = new Map()
        index.changedBranches.clear()
        const visit = async node => {
            node = await node.toMemory()
            if (node.branches) {
                for (let i = 0; i < node.branches.length; i++)
                    await visit(await index.resolveChild(node, i))
            } else if (node.length) {
                directory.references.set(node.uuid, await directory.addBranch(node))
                directory.terminals.set(node.uuid, node)
            }
        }
        await visit(index.rootBranch)
        this.#getRootBranch(key, type)
        this.#database.rootBranch.get(key).set(type, directory)
        index.onBranchesChanged = () => this.#populateRootBranch(key, type)
        return directory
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
