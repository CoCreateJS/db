import { positionRead, positionResponse } from '../position.js'
import { applyUpdate, queryData, searchData, sortData, compileGroup, compileKey, decodeContent, uuid } from '@cocreate/utils'
import { rangeRead, updateBranches } from './branches.js'
import { open, request, transact } from './store.js'
import { containsReadBytes, normalizeReadSliceQuery } from '../read-modifiers.js'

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

function seedDefinitions(seeds) {
    if (!isRecord(seeds)) throw new TypeError('seeds must be an object')
    return Object.entries(seeds).map(([name, seed]) => {
        if (!name || name.includes('.') || name.startsWith('$') || name === '__proto__' ||
            !isRecord(seed) || Object.keys(seed).some(key => key !== 'uuid'))
            throw new TypeError('The client prototype requires named seeds without parents')
        if (seed.uuid !== undefined && (typeof seed.uuid !== 'string' || !seed.uuid))
            throw new TypeError('Seed UUID must be a nonempty string')
        return [name, seed.uuid]
    })
}

async function initializeConfig(name, definitions) {
    const db = await open(name, ['config'])
    try {
        return await transact(db, ['config'], 'readwrite', async tx => {
            const store = tx.objectStore('config')
            const saved = await request(store.get('organization'))
            const seeds = Object.assign(Object.create(null), saved?.seeds ?? saved?.roots)
            const ids = new Set(Object.values(seeds).map(seed => seed.uuid))
            let changed = !saved
            for (const [name, supplied] of definitions) {
                const existing = seeds[name]?.uuid
                if (existing) {
                    if (supplied !== undefined && supplied !== existing) throw new Error(`Seed UUID changed: ${name}`)
                    continue
                }
                const uuid = supplied ?? newUuid()
                if (ids.has(uuid)) throw new Error(`Duplicate seed UUID: ${uuid}`)
                ids.add(uuid)
                seeds[name] = { uuid }
                changed = true
            }
            const config = { ...saved, seeds }
            delete config.roots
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

async function executeTree(db, seed, operation, values, payload, filter, ingest, seeds) {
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
                    if (value._tree === undefined && Object.hasOwn(seeds, value.root)) {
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
                    const leaf = { ...value, uuid: value.uuid ?? newUuid(), _tree: seed }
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
                    const created = { uuid: uuid ?? newUuid(), _tree: seed }
                    const id = created.uuid
                    await applyUpdate(created, { ...fields, ...payload.$update, ...$update })
                    if (created.uuid !== id || created._tree !== seed || created.parent !== undefined)
                        throw new Error('immutable identity')
                    save(undefined, created)
                    result.push(created)
                } else if (operation === 'update') throw new Error(`${seed} not found`)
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
    return { ...payload, success: false, error: [error.message] }
}

function resolveProperty(object, path) {
    const parts = path.split('.')
    let parent = object
    for (let index = 0; index < parts.length; index++) {
        const key = parts[index]
        if (parent === null || typeof parent !== 'object' || !Object.hasOwn(parent, key)) return
        const descriptor = Object.getOwnPropertyDescriptor(parent, key)
        if (!descriptor || !Object.hasOwn(descriptor, 'value'))
            throw new TypeError('Binary response paths do not support accessors')
        if (index === parts.length - 1) return { parent, key, value: descriptor.value }
        parent = descriptor.value
    }
}

function restoreReadByteOutputs(response, seed, modifiers) {
    const objects = response?.[seed]
    if (!Array.isArray(objects)) return response
    const replacements = []
    for (const object of objects) for (const [path, descriptor] of modifiers) {
        const target = resolveProperty(object, path)
        if (!target || target.value === undefined) continue
        if (descriptor.type === 'string') {
            if (typeof target.value !== 'string') throw new TypeError('Expected a string $bytes response')
            continue
        }
        let destination = target
        let value = target.value
        if (value && typeof value === 'object' && Object.hasOwn(value, '$binary')) {
            const index = value.$binary
            const collection = object.$binary
            if (!Number.isSafeInteger(index) || index < 0 || !Array.isArray(collection) || index >= collection.length)
                throw new TypeError('Invalid binary response reference for $bytes output')
            destination = { parent: collection, key: index }
            value = collection[index]
        }
        const Constructor = descriptor.type === 'ArrayBuffer' ? ArrayBuffer : globalThis[descriptor.type]
        if (value?.constructor === Constructor) continue
        if (!(value instanceof ArrayBuffer) && !ArrayBuffer.isView(value))
            throw new TypeError(`Expected binary data for $bytes output type ${descriptor.type}`)
        if (typeof SharedArrayBuffer !== 'undefined' &&
            (value instanceof SharedArrayBuffer || ArrayBuffer.isView(value) &&
                value.buffer instanceof SharedArrayBuffer))
            throw new TypeError('Shared binary response buffers are unsupported')
        const converted = descriptor.type === 'ArrayBuffer'
            ? decodeContent({ value, format: 'arraybuffer' })
            : decodeContent({ value, format: 'typedarray', type: descriptor.type })
        replacements.push({ ...destination, converted })
    }
    for (const { parent, key, converted } of replacements) parent[key] = converted
    return response
}

function failedReadResponse(response, seed, error) {
    const result = failure(response, error)
    delete result[seed]
    delete result.$binary
    return result
}

/** Browser replica. config.seeds selects a Tree within each logical scope. */
export async function init({ config, seeds = { storage: {}, database: {}, array: {}, index: {}, object: {} }, namespace = 'DB.client', socket: transport } = {}) {
    if (typeof namespace !== 'string' || !namespace) throw new TypeError('namespace must be a nonempty string')
    const definitions = seedDefinitions(config?.seeds === undefined ? seeds : config.seeds)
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
            const [seed, operation, extra] = String(execute ?? '').replace(/^db\./, '').split('.')
            if (typeof organizationId !== 'string' || !organizationId) throw new TypeError('organizationId is required')
            if ([storage, database].some(name => name != null && (typeof name !== 'string' || !name.trim())))
                throw new TypeError('storage and database must be logical names')
            if (!seed || !operations.has(operation) || extra !== undefined) throw new Error(`Unsupported client operation: ${execute}`)
            if (ingest && payload.success !== true) return payload
            // Projected reads are partial views, not replica snapshots.
            if (ingest && operation === 'read' && payload.filter?.isFilter !== false && payload.filter?.key != null) return payload
            if (ingest && operation === 'read' && payload.filter?.isFilter !== false && payload.filter?.position !== undefined) return payload
            const position = !ingest && positionRead(payload.filter, operation)
            const filter = !ingest && payload.filter?.isFilter !== false ? (position ? { ...payload.filter } : payload.filter) : undefined
            if (position) {
                delete filter.position
                delete filter.key
            }
            let project
            if (filter?.key != null) {
                if (operation !== 'read') throw new Error('Key projection is only supported for reads')
                project = compileKey(filter.key)
            }
            if (filter?.group != null) compileGroup(filter.group)
            const replay = !ingest && operation === 'update' && Array.isArray(payload.$update)
            const input = replay ? payload.$update : payload[seed]
            let values = (input === undefined ? [] : Array.isArray(input) ? input : [input]).map(value =>
                typeof value === 'string' && seed !== 'object' && !ingest ? { name: value } : value)
            if (seed === 'object' && !replay) values = values.filter(value => typeof value !== 'string')
            if (filter !== undefined && (!isRecord(filter) || operation === 'create'))
                throw new Error('Invalid filter')
            if (replay && (filter || payload.upsert || values.some(value => !isRecord(value) || typeof value.uuid !== 'string' || !value.uuid)))
                throw new Error('Mutation replay requires UUIDs without filters or upsert')
            if (operation === 'update' && !ingest && !replay && !values.length && !filter && payload[seed] === undefined)
                throw new Error(`${seed}.update requires an identity or filter`)
            if (values.some(value => !isRecord(value))) throw new TypeError(`${seed} must contain objects`)
            const partition = await organization(organizationId)
            const treeUuid = partition.config.seeds[seed]?.uuid
            if (!treeUuid) throw new Error(`Seed is not configured: ${seed}`)
            const scope = seed === 'storage' ? [] : seed === 'database' ? [storage] :
                seed === 'array' ? [storage, database] : [storage, database, array]
            const key = scope.some(value => value !== undefined)
                ? JSON.stringify([treeUuid, ...scope]) : treeUuid
            const db = await openTree(partition, key)
            const result = await executeTree(db, seed, operation, values, payload, filter, ingest, partition.config.seeds)
            const response = {
                ...payload, [seed]: result.leaves, success: true,
                ...(filter ? { filter: { ...filter, startingIndex: result.start,
                    index: result.start + result.leaves.length, limit: result.limit, count: result.count } } : {})
            }
            if (position) return positionResponse(response, seed, payload.filter, position)
            if (!ingest && operation === 'read' && filter?.key != null)
                response[seed] = result.leaves.map(project)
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

        const [, seed, operation] = dbMethod.exec(requestPayload.execute) ?? []
        const isDatabaseOperation = Boolean(seed && operations.has(operation))
        let byteModifiers
        try {
            const query = requestPayload.filter?.query
            if (isDatabaseOperation && operation === 'read' && containsReadBytes(query))
                byteModifiers = normalizeReadSliceQuery(query).bytes
        } catch (error) {
            return failure(requestPayload, error)
        }
        const hasByteModifiers = Boolean(byteModifiers?.size)
        if (hasLocalStorage && isDatabaseOperation && operation === 'create' && requestPayload[seed] !== undefined) {
            const identify = value => value && typeof value === 'object'
                ? { ...value, uuid: value.uuid ?? newUuid() }
                : value
            requestPayload[seed] = Array.isArray(requestPayload[seed])
                ? requestPayload[seed].map(identify) : identify(requestPayload[seed])
        }

        const local = !hasByteModifiers && hasLocalStorage && isDatabaseOperation &&
            (operation !== 'read' || options.cache !== false)
            ? await executeRequest(localScope(requestPayload, socket))
            : undefined

        if (hasByteModifiers && (requestPayload.send === false || options.localOnly === true))
            return failure(requestPayload, new Error('$bytes reads require remote DB execution'))

        if (requestPayload.send === false || options.localOnly === true) {
            return local ?? failure(requestPayload, new Error('Local database is unavailable'))
        }

        if (typeof socket?.send !== 'function') {
            if (hasByteModifiers)
                return failure(requestPayload, new Error('$bytes reads require remote DB execution'))
            return local ?? failure(requestPayload, new Error('Socket service is unavailable and local execution was not available'))
        }

        let response
        try {
            response = await socket.send(requestPayload)
        } catch (error) {
            if (hasByteModifiers) return failure(requestPayload, error)
            throw error
        }
        if (hasByteModifiers && (!response || typeof response !== 'object' ||
            (response.success !== true && response.success !== false)))
            return failure(requestPayload, new Error('Remote DB returned an invalid response'))
        if (hasByteModifiers && response?.success === true) {
            try {
                response = restoreReadByteOutputs(response, seed, byteModifiers)
            } catch (error) {
                return failedReadResponse(response, seed, error)
            }
        }
        if (!hasByteModifiers && hasLocalStorage && response?.success === true && dbMethod.test(response.execute)) {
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
