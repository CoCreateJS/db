import execute from './execute.js'
import planner from '../planner.js'
import { treeContexts } from './context.js'
import { Leaves, updateLeaf } from './leaves.js'
import { BranchStorage, isStructuralId } from './branches.js'
import { createManager, attachDirectory } from '../manager.js'
import { emptyPersistence } from '../../persistence/index.js'
import { compareMutationPrecedence, isLocalMutationOrigin, mutationTimestamp } from '../uniqueness.js'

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
    async #getBranch(key, id) {
        if (typeof key !== 'string' || !key || !isStructuralId(id))
            throw new TypeError('Field path and structural identity are required')
        const index = this.#database.tree.get(key)
        if (!index) return undefined
        await attachDirectory(index)
        return index.directory.findTerminal(id)
    }

    init(options = {}) {
        return this.#initializing ??= this.#initialize(options)
    }

    async #initialize(options) {
        if (!isRecord(options) || !isRecord(options.seeds))
            throw new TypeError('Tree.init requires a configuration with seeds')
        this.uuid = options.uuid
        this.path = options.path ?? options.basePath ?? options.directory
        if (typeof this.uuid !== 'string' || !this.uuid) throw new TypeError('Tree.init requires a named Sprout address')
        this.seeds = options.persistenceSeeds
        const stored = this.#persistence ? await this.persistence.execute({ operation: 'read', structured: true, kind: 'sprout', organizationId: this.organizationId ?? this.uuid, seed: this.uuid, uuid: this.uuid, seeds: this.seeds, path: this.path }) : undefined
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
            pendingOrigin: uuid => tree.#manager.pendingOrigin(uuid),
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
            acceptBinaries: this.#manager.acceptBinaries,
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

    async #populateRoot(key) {
        const index = this.#database.tree.get(key)
        if (!index) return
        return attachDirectory(index)
    }

    async isUnique(unique, exclude, request = {}, context = {}) {
        const result = Object.create(null)
        const conflicts = []
        const { storage, database, array } = request
        for (const [key, value] of Object.entries(unique)) {
            const query = { $and: [{ [key]: { $eq: value } }, ...(exclude === undefined ? [] : [{ uuid: { $ne: exclude } }])] }
            const filter = context.incoming
                ? { query, limit: 0 }
                : { query, key: { [key]: 1 }, limit: 1 }
            const read = () => this.execute({ execute: 'object.read', storage, database, array, filter })
            const response = context.incoming && typeof context.runLocalOnly === 'function'
                ? await context.runLocalOnly(read) : await read()
            if (response.success !== true || !Array.isArray(response.object)) {
                result[key] = null
                continue
            }
            result[key] = !response.object.length
            if (context.incoming && response.object.length) {
                const incomingObject = context.operation === 'update'
                    ? { updated: { on: context.candidateTimestamp } } : context.candidate
                const incoming = { object: incomingObject, origin: context.origin, participantKnown: false }
                for (const object of response.object) {
                    const pending = typeof context.pendingOrigin === 'function' && object?.uuid
                        ? context.pendingOrigin(object.uuid) : undefined
                    const existing = { object, origin: pending,
                        participantKnown: isLocalMutationOrigin(pending, context.participant) }
                    conflicts.push({ key, uuid: object?.uuid, value,
                        timestamp: mutationTimestamp(object),
                        origin: pending,
                        participantKnown: existing.participantKnown,
                        precedence: compareMutationPrecedence(incoming, existing) })
                }
            }
        }
        if (conflicts.length) Object.defineProperty(result, 'conflicts', { value: conflicts })
        return result
    }

    /** Stream index entries in an inclusive value range without materializing them. */
    async *#range(key, { min, max, branchUuid } = {}) {
        const index = this.#database.tree.get(key)
        if (!index) return
        await this.#populateRoot(key)
        const selected = branchUuid !== undefined && branchUuid !== null
        const branch = selected ? await index.directory.findTerminal(branchUuid, min, max) : undefined
        if (selected && !branch) return
        yield* index.scan(min, max, branch)
    }

    /** Read-only range stream. Use visitRange when the callback may mutate leaves. */
    async *#rangeLeaves(key, range = {}) {
        for await (const entry of this.#range(key, range)) {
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
