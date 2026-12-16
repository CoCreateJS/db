import { applyUpdate, queryData, searchData, sortData, compileGroup, compileKey, uuid } from '@cocreate/utils'
import { rangeRead, updateBranches } from './branches.js'
import { open, request, transact } from './store.js'

const operations = new Set(['create', 'read', 'update', 'delete'])
const dbMethod = /^db\.([^.]+)\.(create|read|update|delete)$/
const stores = ['leaves', 'branches']
const newUuid = () => uuid().replaceAll('-', '')
const isRecord = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype

function getSocket() {
    return typeof window !== 'undefined' ? window.CoCreate?.socket : undefined
}

function localScope(data, socket) {
    return {
        ...data,
        storage: data.storage ?? socket?.storage ?? 'production',
        database: data.database ?? socket?.database ?? 'app'
    }
}

function rootDefinitions(roots) {
    if (!isRecord(roots)) throw new TypeError('roots must be an object')
    return Object.entries(roots).map(([name, root]) => {
        if (!name || name.includes('.') || name.startsWith('$') || name === '__proto__' ||
            !isRecord(root) || Object.keys(root).some(key => key !== 'uuid'))
            throw new TypeError('The client prototype requires named roots without parents')
        if (root.uuid !== undefined && (typeof root.uuid !== 'string' || !root.uuid))
            throw new TypeError('Root UUID must be a nonempty string')
        return [name, root.uuid]
    })
}

async function initializeConfig(name, definitions) {
    const db = await open(name, ['config'])
    try {
        return await transact(db, ['config'], 'readwrite', async tx => {
            const store = tx.objectStore('config')
            const saved = await request(store.get('organization'))
            const roots = Object.assign(Object.create(null), saved?.roots)
            const ids = new Set(Object.values(roots).map(root => root.uuid))
            let changed = !saved
            for (const [name, supplied] of definitions) {
                const existing = roots[name]?.uuid
                if (existing) {
                    if (supplied !== undefined && supplied !== existing) throw new Error(`Root UUID changed: ${name}`)
                    continue
                }
                const uuid = supplied ?? newUuid()
                if (ids.has(uuid)) throw new Error(`Duplicate root UUID: ${uuid}`)
                ids.add(uuid)
                roots[name] = { uuid }
                changed = true
            }
            const config = { ...saved, roots }
            if (changed) store.put(config, 'organization')
            return config
        })
    } finally { db.close() }
}

function openTree(organization, uuid) {
    let connection = organization.trees.get(uuid)
    if (!connection) {
        connection = open(`${organization.prefix}:tree:${encodeURIComponent(uuid)}`, stores)
        organization.trees.set(uuid, connection)
        connection.catch(() => organization.trees.delete(uuid))
    }
    return connection
}

const select = (leaf, value) => value.uuid
    ? leaf.uuid === value.uuid
    : value.name !== undefined && leaf.name === value.name

function stamp(leaf) {
    return Date.parse(leaf?.updated?.on ?? leaf?.created?.on)
}

async function executeTree(db, root, operation, values, payload, filter, ingest, roots) {
    const read = operation === 'read' && !ingest
    const { startingIndex: start = filter?.index ?? 0, limit = 50 } = filter ?? {}
    if (filter && (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(limit) || limit < 0))
        throw new Error('invalid pagination')

    if (read && filter && filter.group == null && !values.length) {
        const indexed = await rangeRead(db, filter)
        if (indexed) return indexed
    }

    return transact(db, read ? ['leaves'] : stores, read ? 'readonly' : 'readwrite', async tx => {
        const leaves = tx.objectStore('leaves')
        const branches = read ? undefined : tx.objectStore('branches')
        const save = (previous, leaf) => {
            if (leaf) leaves.put(leaf, leaf.uuid)
            else leaves.delete(previous.uuid)
            updateBranches(branches, previous, leaf)
        }
        const result = []
        const scoped = new Map()
        const lookup = async value => value.uuid ? request(leaves.get(value.uuid)) :
            (await request(leaves.getAll())).find(leaf => select(leaf, value))
        if (ingest || operation === 'create') {
            for (const value of values) {
                if (ingest) {
                    if (!value.uuid) continue
                    if (value._tree === undefined && Object.hasOwn(roots, value.root)) {
                        value._tree = value.root
                        delete value.root
                    }
                    const previous = await lookup(value)
                    if (stamp(previous) > stamp(value)) continue
                    if (operation === 'delete') {
                        if (previous) save(previous, undefined)
                        continue
                    }
                    save(previous, value)
                    result.push(value)
                } else {
                    const leaf = { ...value, uuid: value.uuid ?? newUuid(), _tree: root }
                    leaves.add(leaf, leaf.uuid)
                    updateBranches(branches, undefined, leaf)
                    result.push(leaf)
                }
            }
            return { leaves: result }
        }

        if (filter) {
            const candidates = (await request(leaves.getAll())).filter(leaf =>
                queryData(leaf, filter.query ?? {}) && searchData(leaf, filter.search))
            if (filter.sort?.length) sortData(candidates, [...filter.sort, { key: 'uuid', direction: 'asc' }])
            for (const leaf of candidates) {
                const value = values.find(value => select(leaf, value))
                if (!values.length || value) scoped.set(leaf.uuid, { leaf, value })
            }
        } else {
            for (const value of values) {
                const leaf = await lookup(value)
                if (leaf) scoped.set(leaf.uuid, { leaf, value })
                else if (operation === 'update' && payload.upsert && values.length === 1 && !Array.isArray(payload.$update)) {
                    const { uuid, $update, ...fields } = value
                    const created = { uuid: uuid ?? newUuid(), _tree: root }
                    const id = created.uuid
                    await applyUpdate(created, { ...fields, ...payload.$update, ...$update })
                    if (created.uuid !== id || created._tree !== root || created.parent !== undefined)
                        throw new Error('immutable identity')
                    save(undefined, created)
                    result.push(created)
                } else if (operation === 'update') throw new Error(`${root} not found`)
            }
        }

        const mutations = []
        const group = filter?.group == null ? undefined : compileGroup(filter.group)
        const selected = [...scoped.values()]
        if (group) {
            let count = 0
            for (const item of selected) if (group(item.leaf)) selected[count++] = item
            selected.length = count
        }
        const page = selected.slice(filter ? start : 0, filter && limit ? start + limit : undefined)
        for (const { leaf, value } of page) {
            if (operation === 'update') {
                const { uuid, _tree: ignoredTree, parent, $update, ...fields } = value ?? {}
                const updated = structuredClone(leaf)
                const patch = { ...fields, ...(Array.isArray(payload.$update) ? {} : payload.$update), ...$update }
                const { mutation } = await applyUpdate(updated, patch)
                if (mutation) {
                    if (updated.uuid !== leaf.uuid || updated._tree !== leaf._tree || updated.parent !== leaf.parent)
                        throw new Error('immutable identity')
                    save(leaf, updated)
                    mutations.push({ ...mutation, uuid: leaf.uuid })
                }
                result.push(updated)
                continue
            }
            if (operation === 'delete') save(leaf, undefined)
            result.push(leaf)
        }
        return { leaves: result, start, limit, count: selected.length, mutations }
    })
}

function failure(payload, error) {
    return { ...payload, awareness: [], success: false, error: [error.message] }
}

/** Browser replica. config.roots selects a Tree within each logical scope. */
export async function init({ config, roots = { storage: {}, database: {}, array: {}, index: {}, object: {} }, namespace = 'DB.client', socket: transport } = {}) {
    if (typeof namespace !== 'string' || !namespace) throw new TypeError('namespace must be a nonempty string')
    const definitions = rootDefinitions(config?.roots === undefined ? roots : config.roots)
    const hasLocalStorage = Boolean(globalThis.indexedDB)
    const organizations = new Map()
    const pending = new Set()
    let closing

    function organization(id) {
        let initialization = organizations.get(id)
        if (!initialization) {
            const prefix = `${encodeURIComponent(namespace)}:${encodeURIComponent(id)}`
            initialization = initializeConfig(`${prefix}:config`, definitions)
                .then(config => ({ prefix, config, trees: new Map() }))
            organizations.set(id, initialization)
            initialization.catch(() => organizations.delete(id))
        }
        return initialization
    }

    async function executeRequest(payload = {}, ingest = false) {
        if (closing) return failure(payload, new Error('DB is closing'))
        const task = (async () => {
            const { organizationId, execute, storage, database, array } = payload
            const [root, operation, extra] = String(execute ?? '').replace(/^db\./, '').split('.')
            if (typeof organizationId !== 'string' || !organizationId) throw new TypeError('organizationId is required')
            if ([storage, database].some(name => name != null && (typeof name !== 'string' || !name.trim())))
                throw new TypeError('storage and database must be logical names')
            if (!root || !operations.has(operation) || extra !== undefined) throw new Error(`Unsupported client operation: ${execute}`)
            if (ingest && payload.success !== true) return payload
            // Projected reads are partial views, not replica snapshots.
            if (ingest && operation === 'read' && payload.filter?.isFilter !== false && payload.filter?.key != null) return payload
            const filter = !ingest && payload.filter?.isFilter !== false ? payload.filter : undefined
            let project
            if (filter?.key != null) {
                if (operation !== 'read') throw new Error('Key projection is only supported for reads')
                project = compileKey(filter.key)
            }
            if (filter?.group != null) compileGroup(filter.group)
            const replay = !ingest && operation === 'update' && Array.isArray(payload.$update)
            const input = replay ? payload.$update : payload[root]
            let values = (input === undefined ? [] : Array.isArray(input) ? input : [input]).map(value =>
                typeof value === 'string' && root !== 'object' && !ingest ? { name: value } : value)
            if (root === 'object' && !replay) values = values.filter(value => typeof value !== 'string')
            if (filter !== undefined && (!isRecord(filter) || operation === 'create'))
                throw new Error('Invalid filter')
            if (replay && (filter || payload.upsert || values.some(value => !isRecord(value) || typeof value.uuid !== 'string' || !value.uuid)))
                throw new Error('Mutation replay requires UUIDs without filters or upsert')
            if (operation === 'update' && !ingest && !replay && !values.length && !filter && payload[root] === undefined)
                throw new Error(`${root}.update requires an identity or filter`)
            if (values.some(value => !isRecord(value))) throw new TypeError(`${root} must contain objects`)
            const partition = await organization(organizationId)
            const treeUuid = partition.config.roots[root]?.uuid
            if (!treeUuid) throw new Error(`Root is not configured: ${root}`)
            const scope = root === 'storage' ? [] : root === 'database' ? [storage] :
                root === 'array' ? [storage, database] : [storage, database, array]
            const key = scope.some(value => value !== undefined)
                ? JSON.stringify([treeUuid, ...scope]) : treeUuid
            const db = await openTree(partition, key)
            const result = await executeTree(db, root, operation, values, payload, filter, ingest, partition.config.roots)
            const response = {
                ...payload, [root]: result.leaves, awareness: [...new Set(result.leaves.map(leaf => leaf.uuid))], success: true,
                ...(filter ? { filter: { ...filter, startingIndex: result.start,
                    index: result.start + result.leaves.length, limit: result.limit, count: result.count } } : {})
            }
            if (!ingest && operation === 'read' && filter?.key != null)
                response[root] = result.leaves.map(project)
            if (operation === 'update' && !ingest)
                response.$update = result.mutations ?? []
            return response
        })().catch(error => failure(payload, error))
        pending.add(task)
        try { return await task } finally { pending.delete(task) }
    }

    function close() {
        return closing ??= (async () => {
            await Promise.all(pending)
            for (const { status, value } of await Promise.allSettled(organizations.values())) {
                if (status !== 'fulfilled') continue
                for (const tree of await Promise.allSettled(value.trees.values()))
                    if (tree.status === 'fulfilled') tree.value.close()
            }
            organizations.clear()
        })()
    }

    async function execute(payload = {}, options = {}) {
        if (!payload) return null

        const socket = transport ?? getSocket()
        const incoming = options.send === true ||
            (socket && payload.clientId != null && payload.clientId !== socket.clientId)
        if (incoming) {
            if (!hasLocalStorage || payload.success !== true) return payload
            return executeRequest(localScope(payload, socket), true)
        }

        const requestPayload = { ...payload, timeStamp: payload.timeStamp ?? new Date().toISOString() }
        requestPayload.organizationId ||= await socket?.organizationId?.()
        requestPayload.userId ||= await socket?.userId
        if (!requestPayload.database && options.database) requestPayload.database = options.database

        const [, root, operation] = dbMethod.exec(requestPayload.execute) ?? []
        const isDatabaseOperation = Boolean(root && operations.has(operation))
        if (hasLocalStorage && isDatabaseOperation && operation === 'create' && requestPayload[root] !== undefined) {
            const identify = value => value && typeof value === 'object'
                ? { ...value, uuid: value.uuid ?? newUuid() }
                : value
            requestPayload[root] = Array.isArray(requestPayload[root])
                ? requestPayload[root].map(identify) : identify(requestPayload[root])
        }

        const local = hasLocalStorage && isDatabaseOperation &&
            (operation !== 'read' || options.cache !== false)
            ? await executeRequest(localScope(requestPayload, socket))
            : undefined

        if (options.localOnly === true) {
            return local ?? failure(requestPayload, new Error('Local database is unavailable'))
        }

        if (typeof socket?.send !== 'function') {
            return local ?? failure(requestPayload, new Error('Socket service is unavailable and local execution was not available'))
        }

        const response = await socket.send(requestPayload)
        if (hasLocalStorage && response?.success === true && dbMethod.test(response.execute)) {
            await executeRequest(localScope(response, socket), true)
        }
        return response
    }

    const client = { execute, ingest: payload => hasLocalStorage
        ? executeRequest(localScope(payload, transport ?? getSocket()), true) : Promise.resolve(payload), close }
    if (typeof window !== 'undefined') {
        window.CoCreate ||= {}
        window.CoCreate.db = client
    }
    return client
}

let defaultClient
export default {
    init,
    async execute(payload, options) {
        defaultClient ??= init()
        return (await defaultClient).execute(payload, options)
    }
}
