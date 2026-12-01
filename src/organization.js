import { uuid, sortData } from '@cocreate/utils'
import { executePersistence, emptyPersistence, submitPersistence } from './persistence.js'

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const newUuid = () => uuid().replaceAll('-', '')
const invalidRootName = new Set(['__proto__', 'constructor', 'prototype', '$'])
export const updateOrganizationPersistence = Symbol('updateOrganizationPersistence')
export const executeOrganization = Symbol('executeOrganization')

function normalizeRoots(input, previous = {}) {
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

function rootSchema(roots) {
    const namesByUuid = new Map(Object.entries(roots).map(([name, entry]) => [entry.uuid, name]))
    const nodes = Object.create(null)
    for (const name of Object.keys(roots)) nodes[name] = Object.create(null)
    const schema = Object.create(null)
    for (const [name, entry] of Object.entries(roots)) {
        const parentName = entry.parent === undefined ? undefined : namesByUuid.get(entry.parent)
        if (entry.parent !== undefined && !parentName) throw new Error(`Unknown parent root for ${name}: ${entry.parent}`)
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

/** Organization roots resolve envelopes to independent, single-primary Trees. */
export class Organization {
    #roots = Object.create(null)
    #schema
    #rootNamesByUuid = new Map()
    #options
    #dispatch
    #persistenceResource
    #path
    #resolving = new Map()
    #creating = new Set()
    constructor(organizationUuid, options = {}) {
        this._id = options._id
        this.uuid = organizationUuid
        this.#options = options
        this.#persistenceResource = options.persistence || emptyPersistence
        this.#path = options.path
        this.persistence = []
        this.#dispatch = options.dispatch
        const executeRoot = async ({ operation, path, data } = {}) => {
                if (operation !== 'set') throw new TypeError(`Unsupported roots operation: ${operation}`)
                if (path !== undefined && typeof path !== 'string') throw new TypeError('Root path must be a string')
                const previousRoots = this.#roots
                const next = structuredClone(previousRoots)
                if (path !== undefined) {
                    if (!path || path.includes('.')) throw new Error('Root path must be a root name')
                    if (data === undefined) delete next[path]
                    else next[path] = data
                }
                const roots = normalizeRoots(path === undefined ? data : next, previousRoots)
                const schema = rootSchema(roots)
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
                const entries = await this.#allTreeEntries()
                for (const { primary, rootName } of entries) {
                    const oldConfig = this.#treeConfiguration(primary, rootName)
                    if (!roots[rootName]) {
                        if (await this.#dispatch({ operation: 'hasRoot', uuid: primary, config: oldConfig, request: rootName }))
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
                            !await this.#dispatch({ operation: 'hasRoot', uuid: primary, config: oldConfig, request: name })) continue
                        throw new Error('Cannot remove or change the structure of an occupied root')
                    }
                }
                this.#roots = roots
                this.#schema = schema
                this.#rootNamesByUuid = namesByUuid
                this.#save()
                const trees = new Map()
                for (const { primary, rootName } of entries) {
                    let names = trees.get(primary)
                    if (!names) trees.set(primary, names = [])
                    names.push(rootName)
                }
                for (const [primary, names] of trees) {
                    const rootName = names.find(name => roots[name])
                    if (!rootName) {
                        await this.#dispatch({ operation: 'drop', uuid: primary })
                        continue
                    }
                    const config = this.#treeConfiguration(primary, rootName)
                    await this.#dispatch({ operation: 'configure', uuid: primary, config, roots: config.roots })
                }
                return structuredClone(path === undefined ? this.#roots : this.#roots[path])
            }
        const root = Object.freeze({
            get: path => structuredClone(path === undefined ? this.#roots : this.#roots[path]),
            execute: request => options.guard ? options.guard(() => executeRoot(request)) : executeRoot(request)
        })
        this.db = Object.freeze({
            root,
            execute: payload => options.guard ? options.guard(() => this.#execute(payload)) : this.#execute(payload)
        })
    }

    [updateOrganizationPersistence](resource) { this.#persistenceResource = resource || emptyPersistence }
    [executeOrganization](payload) { return this.#execute(payload) }

    async init(config) {
        const stored = await executePersistence(this, { operation: 'read', kind: 'config' }, this.#persistenceResource, this.#path)
        const savedRoots = stored ? JSON.parse(stored).roots : undefined
        const roots = normalizeRoots(config.roots, savedRoots)
        this.#schema = rootSchema(roots)
        this.#rootNamesByUuid = new Map(Object.entries(roots).map(([name, root]) => [root.uuid, name]))
        this.#roots = roots
        this.#save()
        return this
    }

    get roots() { return structuredClone(this.#roots) }

    #save() {
        submitPersistence(this, { operation: 'write', kind: 'config', data: JSON.stringify({ roots: this.#roots }) }, this.#persistenceResource, this.#path)
    }

    #treeConfiguration(uuid, rootName) {
        const root = this.#roots[rootName]
        if (!root) throw new Error(`Root is not configured: ${rootName}`)
        const parentName = root.parent === undefined ? undefined : this.#rootNamesByUuid.get(root.parent)
        const roots = parentName === undefined ? { [rootName]: this.#rootNode(rootName) } : this.#rootNode(parentName)
        return { ...this.#options.treeOptions, uuid, roots, ...(parentName === undefined ? {} : { parent: uuid }) }
    }

    async #run(uuid, request) {
        const root = String(request.method ?? '').split('.')[0]
        return await this.#dispatch({ operation: 'execute', uuid, config: this.#treeConfiguration(uuid, root), request })
    }

    #rootPath(target) {
        if (!this.#roots[target]) throw new Error(`Root is not configured: ${target}`)
        const path = [target]
        let parent = this.#roots[target].parent
        while (parent !== undefined) {
            const name = this.#rootNamesByUuid.get(parent)
            if (!name) throw new Error(`Unknown parent root for ${target}: ${parent}`)
            path.unshift(name)
            parent = this.#roots[name].parent
        }
        return path
    }

    #rootNode(name) {
        let node = this.#schema
        for (const root of this.#rootPath(name)) node = node?.[root]
        return node
    }

    async #findPrimaries(payload, target, create) {
        const path = this.#rootPath(target)
        let primaries = [this.#roots[path[0]].uuid]
        for (const root of path.slice(0, -1)) {
            const ref = reference(payload, root)
            if (!ref && create) throw new Error('Missing root reference')
            const next = []
            for (const primary of primaries) {
                let leaves = []
                if (ref?.name) {
                    const leaf = await this.#dispatch({ operation: 'findRoot', uuid: primary,
                        config: this.#treeConfiguration(primary, root), root, name: ref.name })
                    if (leaf) leaves = [leaf]
                    else {
                        const found = await this.#run(primary, { method: `${root}.read`, [root]: { name: ref.name } })
                        if (!found.success) throw new Error(found.error.join(', '))
                        leaves = found[root]
                    }
                } else if (!ref) {
                    const resident = await this.#dispatch({ operation: 'listRoots', uuid: primary,
                        config: this.#treeConfiguration(primary, root), root })
                    const found = await this.#run(primary, { method: `${root}.read`, filter: { query: {}, limit: 0 } })
                    if (!found.success) throw new Error(found.error.join(', '))
                    leaves = [...new Map([...resident, ...found[root]].map(leaf => [leaf.uuid, leaf])).values()]
                }
                if (!leaves.length && ref?.uuid) {
                    const found = await this.#run(primary, { method: `${root}.read`, [root]: { uuid: ref.uuid } })
                    if (!found.success) throw new Error(found.error.join(', '))
                    leaves = found[root]
                }
                if (!leaves.length && create && ref?.name) {
                    const key = JSON.stringify([primary, root, ref.name])
                    let pending = this.#resolving.get(key)
                    if (!pending) {
                        pending = (async () => {
                            const result = await this.#run(primary, { method: `${root}.create`, [root]: { name: ref.name } })
                            if (!result.success) throw new Error(result.error.join(', '))
                            return result[root]
                        })()
                        this.#resolving.set(key, pending)
                    }
                    try { leaves = await pending } finally { if (this.#resolving.get(key) === pending) this.#resolving.delete(key) }
                }
                if (!leaves.length && create) throw new Error(`Root leaf not found: ${root}`)
                next.push(...leaves.map(leaf => leaf.uuid))
            }
            primaries = next
        }
        return primaries
    }

    async #allTreeEntries() {
        const entries = []
        const visit = async (rootName, primary) => {
            entries.push({ rootName, primary })
            const resident = await this.#dispatch({ operation: 'listRoots', uuid: primary,
                config: this.#treeConfiguration(primary, rootName), root: rootName })
            const result = await this.#run(primary, { method: `${rootName}.read`, filter: { query: {}, limit: 0 } })
            if (!result.success) throw new Error(result.error.join(', '))
            const rootUuid = this.#roots[rootName].uuid
            const children = Object.entries(this.#roots).filter(([, root]) => root.parent === rootUuid)
            const leaves = [...new Map([...resident, ...result[rootName]].map(leaf => [leaf.uuid, leaf])).values()]
            for (const leaf of leaves) for (const [child] of children) await visit(child, leaf.uuid)
        }
        for (const [name, root] of Object.entries(this.#roots))
            if (root.parent === undefined) await visit(name, root.uuid)
        return entries
    }

    async #execute(payload = {}) {
        const [target, operation] = String(payload.method ?? '').split('.')
        const empty = () => ({ ...payload, [target]: [], awareness: [], success: true })
        const reserved = []
        try {
            if (!['create', 'read', 'update', 'delete'].includes(operation)) throw new Error(`Unsupported CRUD method: ${payload.method}`)
            if (operation === 'create' || payload.upsert) {
                const values = Array.isArray(payload[target]) ? payload[target] : [payload[target]]
                for (const value of values) if (value?.uuid) {
                    if (this.#creating.has(value.uuid)) throw new Error('duplicate identity')
                    this.#creating.add(value.uuid)
                    reserved.push(value.uuid)
                }
            }
            const create = operation === 'create' || payload.upsert === true
            let primaries = await this.#findPrimaries(payload, target, create)
            const inputs = payload[target] === undefined ? [] : Array.isArray(payload[target]) ? payload[target] : [payload[target]]
            if (!primaries.length) return empty()
            if (operation === 'create' || payload.upsert) {
                const ids = inputs.filter(value => value.uuid).map(value => value.uuid)
                const existing = ids.length ? await this.#dispatch({ operation: 'lookup', uuids: ids }) : []
                if (existing.some(leaf => operation === 'create' || !primaries.includes(leaf.primary))) throw new Error('duplicate identity')
                if (ids.length) for (const { primary } of await this.#allTreeEntries()) {
                    if (primaries.includes(primary)) continue
                    for (const id of ids) if (await executePersistence(this, { operation: 'has', kind: 'leaf', uuid: id, primary }, this.#persistenceResource, this.#path))
                        throw new Error('duplicate identity')
                }
            }
            let response
            if (primaries.length === 1) {
                const primary = primaries[0]
                const children = Object.values(this.#roots).some(root => root.parent === this.#roots[target].uuid)
                if (operation === 'delete' && children) {
                    const selected = await this.#run(primary, { ...payload, method: `${target}.read` })
                    if (!selected.success) return selected
                    for (const leaf of selected[target]) await this.#assertRemovable(leaf)
                    response = await this.#run(primary, { ...payload, filter: undefined, [target]: selected[target].map(({ uuid }) => ({ uuid })) })
                    if (selected.filter) response.filter = selected.filter
                } else response = await this.#run(primary, payload)
            }
            else {
                // An organization-wide request combines independent table results.
                const filter = payload.filter?.isFilter === false ? undefined : payload.filter
                if (!filter && !inputs.length) return empty()
                const start = filter?.startingIndex ?? filter?.index ?? 0
                const limit = filter ? filter.limit ?? 50 : 0
                if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(limit) || limit < 0) throw new Error('invalid pagination')
                const selected = []
                const results = await Promise.all(primaries.map(id => this.#run(id, { ...payload,
                    method: `${target}.read`, filter: { ...filter, startingIndex: 0, index: 0, limit: 0 } })))
                for (const result of results) {
                    if (!result.success) return result
                    selected.push(...result[target])
                }
                if (filter?.sort?.length) sortData(selected, [...filter.sort, { key: 'uuid', direction: 'asc' }])
                const page = selected.slice(start, limit ? start + limit : undefined)
                response = { ...empty(), [target]: [], awareness: [], ...(filter ? { filter: { ...filter, startingIndex: start, index: start + page.length } } : {}) }
                for (const leaf of page) {
                    if (operation === 'read') response[target].push(leaf)
                    else {
                        if (operation === 'delete') await this.#assertRemovable(leaf)
                        const original = inputs.find(value => value.uuid === leaf.uuid) ?? inputs[0] ?? {}
                        const result = await this.#run(leaf.parent ?? this.#roots[target].uuid, { ...payload, filter: undefined, [target]: { ...original, uuid: leaf.uuid } })
                        if (!result.success) return result
                        response[target].push(...result[target])
                        if (result.$update) (response.$update ??= []).push(...result.$update)
                    }
                    response.awareness.push(leaf.uuid)
                }
            }
            if (response.success && operation === 'delete') for (const leaf of response[target])
                if (Object.values(this.#roots).some(root => root.parent === this.#roots[target].uuid))
                    await this.#dispatch({ operation: 'drop', uuid: leaf.uuid })
            return response
        } catch (error) { return { ...payload, success: false, error: [error.message] } }
        finally { for (const uuid of reserved) this.#creating.delete(uuid) }
    }

    async #assertRemovable(leaf) {
        const root = this.#roots[leaf.root]
        if (!root) return
        const children = Object.entries(this.#roots).filter(([, child]) => child.parent === root.uuid)
        for (const [name] of children) {
            const result = await this.#run(leaf.uuid, { method: `${name}.read`, filter: { query: {}, limit: 0 } })
            if (!result.success) throw new Error(result.error.join(', '))
            if (result[name].length) throw new Error('Cannot delete a root that still has child leaves')
        }
        if (children.length && await this.#dispatch({ operation: 'occupied', uuid: leaf.uuid, config: this.#treeConfiguration(leaf.uuid, children[0][0]) }))
            throw new Error('Cannot delete a root that still has child leaves')
    }

}
