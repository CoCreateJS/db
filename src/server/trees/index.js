import { touchRevision } from './revision.js'
import { uuid, sortData } from '@cocreate/utils'
import { emptyPersistence } from '../persistence/index.js'
import { Tree } from './tree/index.js'
import { treeContexts } from './tree/context.js'

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const newUuid = () => uuid().replaceAll('-', '')
const invalidRootName = new Set(['__proto__', 'constructor', 'prototype', '$'])

function normalizeSeeds(input, previous = {}) {
    if (!isRecord(input)) throw new TypeError('roots must be an ordinary object')
    const entries = Object.create(null)
    for (const [name, value] of Object.entries(input)) {
        if (!name || name.includes('.') || invalidRootName.has(name)) throw new Error('Invalid root name')
        if (!isRecord(value) || Object.keys(value).some(key => key !== 'uuid' && key !== 'parent'))
            throw new TypeError(`Root ${name} must contain only uuid and parent`)
        entries[name] = { ...value }
    }

    const namesByUuid = new Map()
    for (const [name, entry] of Object.entries(entries)) {
        entry.uuid ??= previous[name]?.uuid ?? newUuid()
        if (typeof entry.uuid !== 'string' || !entry.uuid) throw new TypeError(`Root ${name} requires a non-empty uuid`)
        if (entry.parent !== undefined && (typeof entry.parent !== 'string' || !entry.parent))
            throw new TypeError(`Root ${name} parent must be a root name or uuid`)
        if (namesByUuid.has(entry.uuid)) throw new Error(`Duplicate root uuid: ${entry.uuid}`)
        namesByUuid.set(entry.uuid, name)
    }
    for (const [name, entry] of Object.entries(entries)) {
        if (entry.parent === undefined) continue
        const parentName = namesByUuid.get(entry.parent) ? entry.parent :
            Object.hasOwn(entries, entry.parent) ? entries[entry.parent].uuid : undefined
        if (!parentName) throw new Error(`Unknown parent root for ${name}: ${entry.parent}`)
        entry.parent = parentName
    }
    for (const [name, entry] of Object.entries(entries)) {
        const seen = new Set([entry.uuid])
        let parent = entry.parent
        while (parent !== undefined) {
            if (seen.has(parent)) throw new Error('Cyclic root configuration')
            seen.add(parent)
            const parentName = namesByUuid.get(parent)
            if (!parentName) throw new Error(`Unknown parent root for ${name}: ${parent}`)
            parent = entries[parentName].parent
        }
    }
    return entries
}

function seedSchema(roots) {
    const namesByUuid = new Map(Object.entries(roots).map(([name, entry]) => [entry.uuid, name]))
    const nodes = Object.create(null)
    for (const name of Object.keys(roots)) nodes[name] = Object.create(null)
    const schema = Object.create(null)
    for (const [name, entry] of Object.entries(roots)) {
        const parentName = entry.parent === undefined ? undefined : namesByUuid.get(entry.parent)
        const parent = parentName === undefined ? schema : nodes[parentName]
        parent[name] = nodes[name]
    }
    return schema
}

function reference(payload, root) {
    const value = payload[root.startsWith('$') ? root.slice(1) : root]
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
            entry = { uuid, trees: new Map(), active: 0 }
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

    async #getTree(entry, uuid, config, ownedLayout = false, logicalSeeds) {
        const tables = entry.trees
        let tree = tables.get(uuid)
        if (treeContexts.has(tree) && !entry.eviction) { this.#idle(entry, tree); tree = tables.get(uuid) }
        if (!tree) {
            tree = new Tree()
            tree.uuid = uuid
            tree.organizationId = entry.uuid
            if (this.options.emitIndexed) tree.emitIndexed = this.options.emitIndexed
            if (this.options.persistence) tree.persistence = this.options.persistence
            if (this.options.planner) tree.planner = this.options.planner
            if (this.options.execute) tree.execute = this.options.execute
            tables.set(uuid, tree)
        }
        if (logicalSeeds !== undefined) tree.roots = logicalSeeds
        tree.active++
        try {
            if (!treeContexts.has(tree)) await tree.init(config)
            const context = treeContexts.get(tree)
            if (!this.#treeLayouts.has(tree)) context.onIndexed = error => this.#idle(entry, tree, error)
            this.#treeLayouts.set(tree, ownedLayout ? config?.roots : undefined)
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
        if (!entry.eviction || entry.active) return
        if (entry.trees.size) return
        if (this.organizations.get(entry.uuid) === entry) this.organizations.delete(entry.uuid)
        entry.eviction.resolve()
    }

    #drop(entry, tree) {
        if (!treeContexts.get(tree)?.canDrop || entry?.trees.get(tree.uuid) !== tree) return false
        entry.trees.delete(tree.uuid)
        this.#dropping.delete(tree)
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

    async #executeTree(entry, { operation, uuid, config, request, uuids, roots, root, name, logicalSeeds, indexDefinitions }) {
        const tables = entry.trees
        if (operation === 'drop') {
            const tree = tables.get(uuid)
            if (tree && !this.#drop(entry, tree)) this.#dropping.add(tree)
            return
        }
        let tree = tables.get(uuid)
        let context = treeContexts.get(tree)
        const layout = config?.roots ?? this.#treeLayout(entry, root).roots
        let pending
        // A resident Tree with the current schema can be pinned immediately.
        // Disk-first and memory pressure still run the normal residency checks.
        if (!context || this.#treeLayouts.get(tree) !== layout || this.harvesting ||
            this.options.diskFirst || context.diskFirst) {
            pending = this.#getTree(entry, uuid, config ?? this.#treeConfiguration(entry, uuid, root), true, logicalSeeds)
            tree = tables.get(uuid) ?? await pending
        }
        if (logicalSeeds !== undefined) tree.roots = logicalSeeds
        tree.active++
        try {
            if (pending) {
                await pending
                context = treeContexts.get(tree)
            }
            switch (operation) {
                case 'execute': {
                    tree.indexDefinitions = indexDefinitions
                    return await tree.execute(request)
                }
                case 'hasSeed': return await context.hasSeed(request)
                case 'findSeed': return await context.findSeed(root, name)
                case 'listSeeds': return await context.listSeeds(root)
                case 'configure': {
                    await context.configureSeeds(roots)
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
        const stored = await persistence.execute({ operation: 'read', kind: 'roots', organizationId: entry.uuid, root: entry.uuid, uuid: entry.uuid, path })
        const restore = data => {
            const stored = JSON.parse(data)
            const value = isRecord(stored?.roots) && typeof stored.roots.uuid !== 'string' && (Object.hasOwn(stored, 'created') || Object.hasOwn(stored, 'updated')) ? stored.roots : stored
            if (value !== stored) {
                entry.created = stored.created
                entry.updated = stored.updated
            }
            if (!isRecord(value) || Object.values(value).some(root => !isRecord(root) || typeof root.uuid !== 'string' || !root.uuid))
                throw new Error(`Invalid persisted roots for ${entry.uuid}`)
            const roots = normalizeSeeds(value)
            for (const name of Object.keys(roots)) if (roots[name].parent !== value[name].parent)
                throw new Error(`Unresolved persisted parent for ${name}`)
            return roots
        }
        let roots
        if (stored !== undefined) roots = restore(stored)
        else {
            roots = normalizeSeeds(config.roots)
            entry.created = { on: Date.now() }
            const request = { operation: 'write', kind: 'roots', organizationId: entry.uuid, root: entry.uuid, uuid: entry.uuid, path, data: JSON.stringify({ created: entry.created, roots }) }
            await persistence.execute(request)
        }
        Object.assign(entry, {
            path, treeOptions, roots, schema: seedSchema(roots),
            rootNamesByUuid: new Map(Object.entries(roots).map(([name, root]) => [root.uuid, name])),
            rootPaths: new Map(), rootLayouts: new Map(), resolving: new Map()
        })
        const root = Object.freeze({
            get: name => {
                const roots = this.organizations.get(entry.uuid)?.roots ?? entry.roots
                return structuredClone(name === undefined ? roots : roots[name])
            },
            execute: request => {
                const operation = () => this.#setRoots(entry, request)
                return guard ? guard(operation) : operation()
            }
        })
        const db = Object.freeze({
            root,
            execute: payload => {
                const operation = () => this.executeRequest(entry, payload)
                return guard ? guard(operation) : operation()
            }
        })
        return { uuid: entry.uuid, persistence: [], db, get roots() { return root.get() } }
    }

    async #save(entry, origin) {
        const persistence = this.options.persistence ?? emptyPersistence
        const request = { operation: 'write', kind: 'roots', organizationId: entry.uuid, root: entry.uuid, uuid: entry.uuid, path: entry.path, data: JSON.stringify({ created: entry.created, updated: entry.updated, roots: entry.roots }), ...origin }
        await persistence.execute(request)
    }

    #setRoots(entry, request) {
        return this.#acquireOrganization(entry, current => this.#updateRoots(current, request))
    }

    async #updateRoots(entry, { operation, path, data, serverId, workerId } = {}) {
        if (operation !== 'set') throw new TypeError(`Unsupported roots operation: ${operation}`)
        if (path !== undefined && typeof path !== 'string') throw new TypeError('Root path must be a string')
        const previousRoots = entry.roots
        const next = structuredClone(previousRoots)
        if (path !== undefined) {
            if (!path || path.includes('.')) throw new Error('Root path must be a root name')
            if (data === undefined) delete next[path]
            else next[path] = data
        }
        const roots = normalizeSeeds(path === undefined ? data : next, previousRoots)
        const schema = seedSchema(roots)
        const namesByUuid = new Map(Object.entries(roots).map(([name, root]) => [root.uuid, name]))
        const nodeFor = name => {
            const path = [name]
            let parent = roots[name]?.parent
            while (parent !== undefined) {
                const ancestor = namesByUuid.get(parent)
                if (!ancestor) throw new Error(`Unknown parent root for ${name}: ${parent}`)
                path.unshift(ancestor)
                parent = roots[ancestor].parent
            }
            let node = schema
            for (const root of path) node = node[root]
            return node
        }
        const entries = await this.#allTreeEntries(entry)
        for (const { primary, rootName, logicalSeeds } of entries) {
            const oldConfig = this.#treeConfiguration(entry, primary, rootName)
            if (!roots[rootName]) {
                if (await this.#executeTree(entry, { operation: 'hasSeed', uuid: primary, logicalSeeds, config: oldConfig, request: rootName }))
                    throw new Error('Cannot remove an occupied root')
                continue
            }
            const newConfigRoots = roots[rootName].parent === undefined
                ? { [rootName]: nodeFor(rootName) }
                : nodeFor(namesByUuid.get(roots[rootName].parent))
            for (const [name, definition] of Object.entries(oldConfig.roots)) {
                const replacement = newConfigRoots[name]
                const sameStructure = replacement !== undefined && Boolean(Object.keys(definition).length) === Boolean(Object.keys(replacement).length)
                const changedLink = previousRoots[name]?.uuid !== roots[name]?.uuid ||
                    previousRoots[name]?.parent !== roots[name]?.parent
                if ((sameStructure && !changedLink) ||
                    !await this.#executeTree(entry, { operation: 'hasSeed', uuid: primary, logicalSeeds, config: oldConfig, request: name })) continue
                throw new Error('Cannot remove or change the structure of an occupied root')
            }
        }
        entry.roots = roots
        entry.updated = { on: Date.now() }
        touchRevision(entry.roots)
        entry.schema = schema
        entry.rootPaths.clear()
        entry.rootLayouts.clear()
        entry.rootNamesByUuid = namesByUuid
        await this.#save(entry, { serverId, workerId })
        const trees = new Map()
        for (const { primary, rootName, logicalSeeds } of entries) {
            let tree = trees.get(primary)
            if (!tree) trees.set(primary, tree = { names: [], logicalSeeds })
            tree.names.push(rootName)
        }
        for (const [primary, { names, logicalSeeds }] of trees) {
            const rootName = names.find(name => roots[name])
            if (!rootName) {
                await this.#executeTree(entry, { operation: 'drop', uuid: primary })
                continue
            }
            const config = this.#treeConfiguration(entry, primary, rootName)
            await this.#executeTree(entry, { operation: 'configure', uuid: primary, logicalSeeds, config, roots: config.roots })
        }
        return structuredClone(path === undefined ? entry.roots : entry.roots[path])
    }

    #treeLayout(entry, rootName) {
        let layout = entry.rootLayouts.get(rootName)
        if (layout) return layout
        const root = entry.roots[rootName]
        if (!root) throw new Error(`Root is not configured: ${rootName}`)
        const parent = root.parent === undefined ? undefined : entry.rootNamesByUuid.get(root.parent)
        const roots = parent === undefined ? { [rootName]: this.#rootNode(entry, rootName) } : this.#rootNode(entry, parent)
        layout = { roots, parent }
        entry.rootLayouts.set(rootName, layout)
        return layout
    }

    #treeConfiguration(entry, uuid, rootName) {
        const { roots, parent } = this.#treeLayout(entry, rootName)
        return { ...entry.treeOptions, uuid, roots, ...(parent === undefined ? {} : { parent: uuid }) }
    }

    #run(entry, primary, request, root = String(request.execute ?? '').split('.')[0]) {
        const { uuid, roots: logicalSeeds, indexDefinitions } = primary
        return this.#executeTree(entry, { operation: 'execute', uuid, root, request, logicalSeeds, indexDefinitions })
    }

    #rootPath(entry, target) {
        const existing = entry.rootPaths.get(target)
        if (existing) return existing
        if (!entry.roots[target]) throw new Error(`Root is not configured: ${target}`)
        const path = [target]
        let parent = entry.roots[target].parent
        while (parent !== undefined) {
            const name = entry.rootNamesByUuid.get(parent)
            if (!name) throw new Error(`Unknown parent root for ${target}: ${parent}`)
            path.unshift(name)
            parent = entry.roots[name].parent
        }
        entry.rootPaths.set(target, path)
        return path
    }

    #rootNode(entry, name) {
        let node = entry.schema
        for (const root of this.#rootPath(entry, name)) node = node?.[root]
        return node
    }

    async #findPrimaries(entry, payload, target, create) {
        const path = this.#rootPath(entry, target)
        let primaries = [{ uuid: entry.roots[path[0]].uuid, roots: {} }]
        for (let depth = 0; depth < path.length - 1; depth++) {
            const root = path[depth]
            const ref = reference(payload, root)
            if (!ref && create) throw new Error('Missing root reference')
            let next
            for (const { uuid: primary, roots, indexDefinitions } of primaries) {
                const resolve = leaf => ({ uuid: leaf.uuid, roots: { ...roots, [root]: leaf.name }, indexDefinitions: leaf.indexes })
                let leaves = []
                if (ref?.name) {
                    const leaf = await this.#executeTree(entry, { operation: 'findSeed', uuid: primary, logicalSeeds: roots, root, name: ref.name })
                    if (leaf) {
                        if (primaries.length === 1) {
                            primaries[0] = resolve(leaf)
                            break
                        }
                        next ??= []
                        next.push(resolve(leaf))
                        continue
                    }
                    const found = await this.#run(entry, { uuid: primary, roots, indexDefinitions }, { execute: `${root}.read`, [root]: { name: ref.name } }, root)
                    if (!found.success) throw new Error(found.error.join(', '))
                    leaves = found[root]
                    if (leaves.length > 1) throw new Error(`Conflicting structural identity: ${root}/${ref.name}`)
                } else if (!ref) {
                    const resident = await this.#executeTree(entry, { operation: 'listSeeds', uuid: primary, logicalSeeds: roots,
                        root })
                    const found = await this.#run(entry, { uuid: primary, roots, indexDefinitions }, { execute: `${root}.read`, filter: { query: {}, limit: 0 } })
                    if (!found.success) throw new Error(found.error.join(', '))
                    leaves = [...new Map([...resident, ...found[root]].map(leaf => [leaf.uuid, leaf])).values()]
                }
                if (!leaves.length && ref?.uuid) {
                    const found = await this.#run(entry, { uuid: primary, roots, indexDefinitions }, { execute: `${root}.read`, [root]: { uuid: ref.uuid } })
                    if (!found.success) throw new Error(found.error.join(', '))
                    leaves = found[root]
                }
                if (!leaves.length && create && ref?.name) {
                    const key = JSON.stringify([primary, root, ref.name])
                    let pending = entry.resolving.get(key)
                    if (!pending) {
                        pending = (async () => {
                            // Another request may have created this root after this request's first lookup.
                            const existing = await this.#executeTree(entry, { operation: 'findSeed', uuid: primary,
                                logicalSeeds: roots, root, name: ref.name })
                            if (existing) return [existing]
                            const result = await this.#run(entry, { uuid: primary, roots, indexDefinitions }, { execute: `${root}.create`, [root]: { name: ref.name }, serverId: payload.serverId, workerId: payload.workerId,
                                by: payload.by, userId: payload.userId, clientId: payload.clientId })
                            if (!result.success) throw new Error(result.error.join(', '))
                            return result[root]
                        })()
                        entry.resolving.set(key, pending)
                    }
                    try { leaves = await pending } finally { if (entry.resolving.get(key) === pending) entry.resolving.delete(key) }
                }
                if (!leaves.length && create) throw new Error(`Root leaf not found: ${root}`)
                next ??= []
                for (const leaf of leaves) next.push(resolve(leaf))
            }
            if (next) primaries = next
        }
        return primaries
    }

    async #allTreeEntries(entry) {
        const entries = []
        const visit = async (rootName, primary, logicalSeeds = {}) => {
            entries.push({ rootName, primary, logicalSeeds })
            const resident = await this.#executeTree(entry, { operation: 'listSeeds', uuid: primary,
                config: this.#treeConfiguration(entry, primary, rootName), root: rootName, logicalSeeds })
            const result = await this.#run(entry, { uuid: primary, roots: logicalSeeds }, { execute: `${rootName}.read`, filter: { query: {}, limit: 0 } })
            if (!result.success) throw new Error(result.error.join(', '))
            const rootUuid = entry.roots[rootName].uuid
            const children = Object.entries(entry.roots).filter(([, root]) => root.parent === rootUuid)
            const leaves = [...new Map([...resident, ...result[rootName]].map(leaf => [leaf.uuid, leaf])).values()]
            for (const leaf of leaves) for (const [child] of children) await visit(child, leaf.uuid, { ...logicalSeeds, [rootName]: leaf.name })
        }
        for (const [name, root] of Object.entries(entry.roots))
            if (root.parent === undefined) await visit(name, root.uuid)
        return entries
    }

    async #acquireOrganization(entry, operation) {
        while (this.organizations.get(entry.uuid) !== entry || !entry.organization)
            entry = await this.getOrganization(entry.uuid, entry.initialize)
        return this.#withOrganization(entry, () => operation(entry))
    }

    executeRequest(entry, payload = {}) {
        return this.#acquireOrganization(entry, current => this.#executeRequest(current, payload))
    }

    async #executeRequest(entry, payload) {
        const [target, operation] = String(payload.execute ?? '').split('.')
        const filter = payload.filter?.isFilter === false ? undefined : payload.filter
        const start = filter?.startingIndex ?? filter?.index ?? 0
        const limit = filter ? filter.limit ?? 50 : 0
        const empty = () => ({
            ...payload, [target]: [], awareness: [], success: true,
            ...(filter ? { filter: { ...filter, startingIndex: start, index: start, limit, count: 0 } } : {})
        })
        try {
            if (!['create', 'read', 'update', 'delete'].includes(operation)) throw new Error(`Unsupported CRUD operation: ${payload.execute}`)
            if (filter && (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(limit) || limit < 0)) throw new Error('invalid pagination')
            if (operation === 'create' && filter) throw new Error('Filters are not supported for create')
            const create = operation === 'create' || payload.upsert === true
            const primaries = await this.#findPrimaries(entry, payload, target, create)
            if (!primaries.length) return empty()
            if (operation === 'read' && !payload.upsert && primaries.length === 1)
                return await this.#run(entry, primaries[0], payload, target)
            const inputs = payload[target] === undefined ? [] : Array.isArray(payload[target]) ? payload[target] : [payload[target]]
            let response
            if (primaries.length === 1) {
                const primary = primaries[0]
                if (operation === 'delete' && Object.values(entry.roots).some(root => root.parent === entry.roots[target].uuid)) {
                    const selected = await this.#run(entry, primary, { ...payload, execute: `${target}.read` })
                    if (!selected.success) return selected
                    for (const leaf of selected[target]) await this.#assertRemovable(entry, leaf, primary.roots)
                    response = await this.#run(entry, primary, { ...payload, filter: undefined, [target]: selected[target].map(({ uuid }) => ({ uuid })) })
                    if (selected.filter) response.filter = selected.filter
                } else response = await this.#run(entry, primary, payload)
            }
            else {
                // An organization-wide request combines independent table results.
                if (!filter && !inputs.length) return empty()
                const selected = []
                const results = await Promise.all(primaries.map(id => this.#run(entry, id, { ...payload,
                    execute: `${target}.read`, filter: { ...filter, startingIndex: 0, index: 0, limit: 0 } })))
                for (const result of results) {
                    if (!result.success) return result
                    selected.push(...result[target])
                }
                if (filter?.sort?.length) sortData(selected, [...filter.sort, { key: 'uuid', direction: 'asc' }])
                const page = selected.slice(start, limit ? start + limit : undefined)
                response = empty()
                if (filter) {
                    response.filter.count = selected.length
                    response.filter.index = start + page.length
                }
                for (const leaf of page) {
                    if (operation === 'read') response[target].push(leaf)
                    else {
                        const primary = primaries.find(primary => primary.uuid === (leaf.parent ?? entry.roots[target].uuid))
                        if (operation === 'delete') await this.#assertRemovable(entry, leaf, primary.roots)
                        const original = inputs.find(value => value.uuid === leaf.uuid) ?? inputs[0] ?? {}
                        const result = await this.#run(entry, primary, { ...payload, filter: undefined, [target]: { ...original, uuid: leaf.uuid } })
                        if (!result.success) return result
                        response[target].push(...result[target])
                        if (result.$update) (response.$update ??= []).push(...result.$update)
                        response.awareness.push(...result.awareness)
                    }
                    if (operation === 'read') response.awareness.push(leaf.uuid)
                }
            }
            if (primaries.length > 1) response.awareness = [...new Set(response.awareness)]
            if (response.success && operation === 'delete') for (const leaf of response[target])
                if (Object.values(entry.roots).some(root => root.parent === entry.roots[target].uuid))
                    await this.#executeTree(entry, { operation: 'drop', uuid: leaf.uuid })
            return response
        } catch (error) { return { ...payload, success: false, error: [error.message] } }
    }

    async #assertRemovable(entry, leaf, roots) {
        const root = entry.roots[leaf._tree]
        if (!root) return
        const children = Object.entries(entry.roots).filter(([, child]) => child.parent === root.uuid)
        const logicalSeeds = { ...roots, [leaf._tree]: leaf.name }
        for (const [name] of children) {
            const result = await this.#run(entry, { uuid: leaf.uuid, roots: logicalSeeds }, { execute: `${name}.read`, filter: { query: {}, limit: 0 } })
            if (!result.success) throw new Error(result.error.join(', '))
            if (result[name].length) throw new Error('Cannot delete a root that still has child leaves')
        }
        if (children.length && await this.#executeTree(entry, { operation: 'occupied', uuid: leaf.uuid, logicalSeeds, config: this.#treeConfiguration(entry, leaf.uuid, children[0][0]) }))
            throw new Error('Cannot delete a root that still has child leaves')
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
