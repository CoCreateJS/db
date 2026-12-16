import { uuid, getValueFromObject } from '@cocreate/utils'
import { createLeaf, initializeLeaf, bindIndexRestore, hasIndexEntry, attachIndexEntry, indexValues, type, deferLeaf, reconcileLeaf, removeIndexedEntry } from './tree/leaves.js'
import getLeaves from './query.js'
import { Branches } from './tree/branches.js'
import RootBranch from './tree/rootBranch.js'
import { revision, touchRevision } from './revision.js'

const uuidValue = () => uuid().replaceAll('-', '')
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const STOP = Symbol.for('cocreate.db.tree.stop')
const INDEX_BATCH_SIZE = 1024


const defer = callback => typeof globalThis.setImmediate === 'function'
    ? { handle: globalThis.setImmediate(callback), immediate: true }
    : { handle: globalThis.setTimeout(callback, 0), immediate: false }

const cancelDefer = deferred => {
    if (deferred.immediate) globalThis.clearImmediate(deferred.handle)
    else globalThis.clearTimeout(deferred.handle)
}

function indexTree(tree, size, leafSize, entry, local, leaves, rootBranchRefs) {
    const valueType = type(entry.value)
    let types = tree.get(entry.key)
    if (!types) tree.set(entry.key, types = new Map())
    let index = types.get(valueType)
    if (!index) {
        const rootBranchRef = rootBranchRefs.find(ref => ref.key === entry.key && ref.type === valueType)
        const rootDirectory = rootBranchRef?.kind === 'rootBranch'
        index = new Branches(size, local, entry.key, leafSize,
            rootDirectory ? undefined : rootBranchRef?.uuid,
            { independent: !rootBranchRef || rootDirectory })
        types.set(valueType, index)
        index.rootBranchRef = rootBranchRef ?? { key: entry.key, type: valueType, uuid: index.rootBranch?.uuid }
        if (!rootBranchRef) rootBranchRefs.push(index.rootBranchRef)
        index.valueType = valueType
        index.resolveLeaf = async id => await leaves.get(id)
        if (!rootBranchRef) {
            const directory = new RootBranch(index.rootDirectorySize ?? 5120, local).bindSource(index)
            index.rootBranchRef.uuid = directory.rootBranch.uuid
            index.rootBranchRef.kind = 'rootBranch'
        }
    }
    return index
}

async function insertEntry(tree, size, leafSize, entry, local, leaves, rootBranchRefs) {
    const index = indexTree(tree, size, leafSize, entry, local, leaves, rootBranchRefs)
    await attachDirectory(index)
    await entry.insert(index)
}

export async function attachDirectory(index, size = index.rootDirectorySize ?? 5120) {
    if (index.directory) return index.directory
    index.directoryInitializing ??= index.rootBranchRef?.kind === 'rootBranch'
        ? new RootBranch(size, index.local, index.rootBranchRef.uuid).restoreSource(index, index.rootBranchRef)
        : new RootBranch(size, index.local).attach(index)
    return index.directoryInitializing
}

export async function createManager({ db, owner, size = 1024, leafSize = size, onIdle = () => {} }) {
    const pendingChanges = Object.create(null)
    const inFlight = Object.create(null)
    let queuedCount = 0
    let pendingCount = 0
    const queued = leaf => pendingChanges[leaf.uuid]
    const pendingIndex = Object.freeze({
        get size() { return pendingCount },
        has(leaf) { return !!queued(leaf) || Object.hasOwn(inFlight, leaf.uuid) },
        toJSON() {
            const snapshot = Object.create(null)
            for (const [id, record] of Object.entries(inFlight)) snapshot[id] = { ...record, paths: record.paths === null ? null : [...record.paths] }
            for (const [id, record] of Object.entries(pendingChanges)) {
                const previous = snapshot[id]
                snapshot[id] = { ...record, paths: record.paths === null || previous?.paths === null
                    ? null : [...new Set([...(previous?.paths ?? []), ...record.paths])] }
            }
            return snapshot
        }
    })
    const deleted = db.deleted = new Map()
    let waiters
    function awaitIndex(leaf) {
        if (indexError) return Promise.reject(indexError)
        if (!pendingIndex.has(leaf)) return
        waiters ??= new Map()
        return new Promise((resolve, reject) => {
            let entries = waiters.get(leaf.uuid)
            if (!entries) waiters.set(leaf.uuid, entries = [])
            entries.push({ resolve, reject })
        })
    }
    let scheduled, indexError
    let indexWork = Promise.resolve()
    let configurationDirty = false
    let indexCount = db.config.indexes.length
    function configurationChanged() {
        const changed = configurationDirty || indexCount !== db.config.indexes.length
        configurationDirty = false
        indexCount = db.config.indexes.length
        return changed
    }
    async function submit(request) {
        const result = await owner.persistence.execute({ organizationId: owner.organizationId ?? owner.uuid,
            root: owner.uuid, roots: owner.roots, path: owner.path, ...request })
        if (result?.accepted === false || result?.success === false)
            throw Error('Persistence handoff failed: ' + request.uuid)
    }
    async function storeChanges(leaves, branches, config) {
        const pending = []
        for (const uuid in leaves) pending.push(submit({ ...leaves[uuid], kind: 'leaf', uuid }))
        for (const uuid in branches) pending.push(submit({ kind: 'branch', ...branches[uuid], uuid }))
        if (config) {
            db.config.updated = { on: Date.now() }
            pending.push(submit({ operation: 'write', kind: 'root', uuid: owner.uuid, revision: touchRevision(db.config), data: JSON.stringify(db.config) }))
        }
        const results = await Promise.allSettled(pending)
        const failed = results.find(result => result.status === 'rejected')
        if (failed) throw failed.reason
    }
    for (const rootBranchRef of db.config.indexes) {
        if (!rootBranchRef || typeof rootBranchRef.key !== 'string' || typeof rootBranchRef.type !== 'string' || typeof rootBranchRef.uuid !== 'string') throw Error('Invalid root branch reference')
        const rootDirectory = rootBranchRef.kind === 'rootBranch'
        const tree = new Branches(size, db.local, rootBranchRef.key, leafSize,
            rootDirectory ? undefined : rootBranchRef.uuid, { independent: rootDirectory })
        tree.rootBranchRef = rootBranchRef
        tree.valueType = rootBranchRef.type
        tree.resolveLeaf = async id => await db.leaves.get(id)
        if (rootBranchRef.key !== '_tree') {
            tree.recoverRoot = () => recoverIndex(rootBranchRef)
            tree.persistRoot = async () => {
                syncRootBranchRef(tree)
                await storeChanges(undefined, db.local.takeChanges(tree), configurationChanged())
            }
        }
        const fields = db.tree
        let types = fields.get(rootBranchRef.key)
        if (!types) fields.set(rootBranchRef.key, types = new Map())
        types.set(rootBranchRef.type,tree)
    }
    const insert = entry => insertEntry(db.tree, size, leafSize, entry, db.local, db.leaves, db.config.indexes)
    async function insertEntries(entries) {
        const batches = new Map()
        for (const entry of entries) {
            const index = indexTree(db.tree, size, leafSize, entry, db.local, db.leaves, db.config.indexes)
            let batch = batches.get(index)
            if (!batch) batches.set(index, batch = [])
            batch.push(entry)
        }
        for (const index of batches.keys()) await attachDirectory(index)
        for (const [index, batch] of batches) await index.insertMany(batch)
    }
    async function flushLeaf(leaf, changedPaths, collectEntry) {
        if (deleted.get(leaf.uuid) === leaf) {
            for (const entry of Object.values(await leaf.getIndex())) if (entry.tree) await removeIndexedEntry(entry)
        } else {
            try { await reconcileLeaf(leaf, collectEntry, changedPaths) }
            finally {
                // A live leaf must not retain the temporary batch callback.
                initializeLeaf(leaf, insert)
            }
        }
    }
    function serializeIndex(operation) {
        const task = indexWork.then(operation, operation)
        indexWork = task.catch(() => {})
        return task
    }
    function enqueue(leaf, record, retry = false) {
        const current = pendingChanges[leaf.uuid]
        if (!current) {
            pendingChanges[leaf.uuid] = record
            queuedCount++
            if (!Object.hasOwn(inFlight, leaf.uuid)) pendingCount++
        } else {
            if (!retry) {
                current.operation = record.operation
                current.revision = record.revision
                current.origin = record.origin
            }
            if (current.paths === null || record.paths === null) current.paths = null
            else for (const path of record.paths) if (!current.paths.includes(path)) current.paths.push(path)
        }
    }
    function queueIndex(leaf, changedPaths, origin) {
        touchRevision(leaf)
        enqueue(leaf, {
            operation: deleted.get(leaf.uuid) === leaf ? 'delete' : 'write',
            revision: leaf[revision],
            origin,
            paths: changedPaths === undefined ? null : [...changedPaths]
        })
        schedule()
    }
    const handler={queue:queueIndex}
    async function drain(limit = Infinity) {
        return serializeIndex(async () => {
        if (indexError) throw indexError
        const batch=[]
        for (const id in pendingChanges) {
            if (batch.length >= limit) break
            const record = pendingChanges[id]
            delete pendingChanges[id]
            queuedCount--
            inFlight[id] = record
            const leaf = deleted.get(id) ?? Map.prototype.get.call(db.leaves, id)
            if (!leaf) throw Error(`Queued leaf not found: ${id}`)
            batch.push({ leaf, record, changedPaths: record.paths === null ? undefined : new Set(record.paths) })
        }
        if (!batch.length) return
        // Keep queued leaves resident through reconciliation, then group the
        // resulting entries by index tree for insertion.
        const insertBatch=[]
        const collectEntry = entry => { insertBatch.push(entry) }
        let indexed = false
        try {
            for (const {leaf,changedPaths} of batch) await flushLeaf(leaf,changedPaths,collectEntry)
            if (insertBatch.length) await insertEntries(insertBatch)
            syncRootBranchRefs()
            const leaves = Object.create(null)
            for (const { leaf, record } of batch) {
                // A newer mutation has its own pending reconciliation. Do not certify it here.
                if (pendingChanges[leaf.uuid] || leaf[revision] !== record.revision) {
                    // Reconcile the entire leaf again: asynchronous index work may
                    // have observed more than one mutation during this batch.
                    enqueue(leaf, { operation: deleted.get(leaf.uuid) === leaf ? 'delete' : 'write',
                        revision: leaf[revision], origin: pendingChanges[leaf.uuid]?.origin ?? record.origin, paths: null }, true)
                    continue
                }
                leaves[leaf.uuid] = { operation: record.operation, revision: record.revision, ...record.origin,
                    ...(record.operation === 'write' ? { data: JSON.stringify({ object: leaf }) } : {}) }
            }
            await storeChanges(leaves, db.local?.takeChanges(), configurationChanged())
            indexed = true
        } catch (error) {
            for (const {leaf,record} of batch) enqueue(leaf, record, true)
            indexError = error
            if (waiters) {
                for (const entries of waiters.values()) for (const waiter of entries) waiter.reject(error)
                waiters.clear()
            }
            throw error
        } finally {
            for (const {leaf} of batch) {
                delete inFlight[leaf.uuid]
                if (!queued(leaf)) pendingCount--
            }
            if (indexed) for (const { leaf } of batch)
                if (deleted.get(leaf.uuid) === leaf && !queued(leaf)) deleted.delete(leaf.uuid)
        }
        if (indexed) {
            for (const { leaf, record } of batch) {
                if (queued(leaf) || leaf[revision] !== record.revision) continue
                const entries = waiters?.get(leaf.uuid)
                if (entries) {
                    waiters.delete(leaf.uuid)
                    for (const waiter of entries) waiter.resolve()
                }
                if (owner.emitIndexed) {
                    try { owner.emitIndexed({ organizationId: owner.organizationId ?? owner.uuid, uuid: leaf.uuid, owner: owner.uuid }) }
                    catch (error) { console.error(error) }
                }
            }
            await onIdle()
        }
        })
    }
    function schedule() {
        if (scheduled || !queuedCount || indexError) return
        scheduled = defer(async () => {
            scheduled = undefined
            try { await drain(INDEX_BATCH_SIZE) } catch (error) { await onIdle(error); return }
            schedule()
        })
    }
    function syncRootBranchRef(tree) {
        const ref = tree.rootBranchRef
        const root = tree.directory ? tree.directory.rootBranch : tree.rootBranch
        const metadata = tree.directory ? tree.directory.metadata() :
            { count: root.length, min: root.firstValue, max: root.lastValue }
        if (ref.uuid !== root.uuid || ref.count !== metadata.count ||
            !Object.is(ref.min, metadata.min) || !Object.is(ref.max, metadata.max)) {
            Object.assign(ref, { uuid: root.uuid, ...(tree.directory && { kind: 'rootBranch' }), ...metadata })
            configurationDirty = true
            touchRevision(db.config)
        }
    }

    function syncRootBranchRefs() {
        for (const types of db.tree.values())
            for (const tree of types.values()) if (tree.initialized && (tree.directory || tree.rootBranch)) syncRootBranchRef(tree)
    }

    async function recoverIndex(ref) {
        const catalog = readIndex('_tree', 'string')
        if (!catalog ||
            !Number.isSafeInteger(ref.count) || !Number.isSafeInteger(catalog.rootBranchRef.count)) return
        const ids = new Set()
        for await (const entry of catalog.scan()) ids.add(entry.uuid)
        if (ids.size !== catalog.rootBranchRef.count) return

        const entries = []
        for (const id of ids) {
            const leaf = await getLeaf(id)
            if (!leaf) return
            const value = getValueFromObject(leaf, ref.key)
            if (type(value) !== ref.type) continue
            if (value && typeof value === 'object' && Object.keys(value).length) continue
            entries.push([id, value])
        }
        if (entries.length === ref.count) return entries
    }

    function beginOperation() {
        owner.active++
        owner.weight++
        let released = false
        return { async release() {
            if (released) return
            released = true
            owner.active--
            await onIdle()
        } }
    }

    function getRootBranchRefs(includeBranches = true) {
        return db.config.indexes.map(rootBranchRef => {
            const index = db.tree.get(rootBranchRef.key)?.get(rootBranchRef.type)
            const rootBranch = index?.initialized ? index.rootBranch : undefined
            if (index?.directory) return { ...rootBranchRef, primary: owner.uuid,
                ...index.directory.metadata(),
                ...(includeBranches && { branches: index.directory.residentReferences() }) }
            return { ...rootBranchRef, primary: owner.uuid,
                count: rootBranch?.length ?? rootBranchRef.count,
                min: rootBranch ? rootBranch.firstValue : rootBranchRef.min,
                max: rootBranch ? rootBranch.lastValue : rootBranchRef.max,
                ...(includeBranches && { branches: rootBranch?.branches?.map(branch => index.reference(branch)) ?? [] }) }
        })
    }

    function readIndex(key, valueType) { return db.tree.get(key)?.get(valueType) }

    async function restoreIndexes(leaf, keys) {
        const values = keys === undefined ? indexValues(leaf) : undefined
        for (const key of keys ?? values.keys()) {
            if (key === 'uuid' || hasIndexEntry(leaf, key)) continue
            const value = values ? values.get(key) : getValueFromObject(leaf, key)
            const index = readIndex(key, type(value))
            if (!index) continue
            await attachDirectory(index)
            const entry = await index.lookup(value, leaf.uuid)
            if (entry) attachIndexEntry(leaf, entry)
        }
    }

    async function close() {
        if (scheduled) cancelDefer(scheduled)
        scheduled = undefined
        do { await drain() } while (pendingCount)
        syncRootBranchRefs()
        const branches = db.local?.takeChanges()
        const config = configurationChanged()
        await storeChanges(undefined, branches, config)
    }

    async function visitRange(key, valueType, { min, max, branchUuid } = {}, visit) {
        return visitRanges(key, valueType, [{ min, max, branchUuid }], visit)
    }

    async function visitRanges(key, valueType, ranges, visit) {
        if (typeof visit !== 'function') throw new TypeError('visit must be a function')
        const index = db.tree.get(key)?.get(valueType)
        if (!index || !ranges?.length) return 0
        await attachDirectory(index)
        let count = 0
        for (const range of ranges) {
            const branch = range.branchUuid
                ? await index.directory.findTerminal(range.branchUuid, range.min, range.max)
                : undefined
            if (range.branchUuid && !branch) continue
            for await (const entry of index.scan(range.min, range.max, branch)) {
                const leaf = await getLeaf(entry.uuid)
                if (!leaf || deleted.has(entry.uuid)) continue
                count++
                if (await visit(leaf, entry) === STOP) return count
            }
        }
        return count
    }

    async function visitLeaves(visit) {
        if (typeof visit !== 'function') throw new TypeError('visit must be a function')
        let count = 0
        for await (const leaf of db.leaves.values()) {
            if (!leaf || deleted.has(leaf.uuid)) continue
            count++
            if (await visit(leaf) === STOP) break
        }
        return count
    }


    const names = new Map()
    const structural = root => Object.keys(db.config.roots[root] ?? {}).length > 0
    const treeOf = value => value._tree ?? value.root
    const belongs = value => value.parent === db.config.parent && Object.hasOwn(db.config.roots, treeOf(value))
    async function create(root, value, origin) {
        if (!isRecord(value)) throw new TypeError(`${root} must contain an object`)
        const suppliedUuid = value.uuid != null
        value._tree = root
        if (db.config.parent !== undefined) value.parent = db.config.parent
        else delete value.parent
        value.uuid ??= uuidValue()
        const isRoot = structural(root)
        if (isRoot && (typeof value.name !== 'string' || !value.name || names.has(JSON.stringify([root, value.name])))) throw Error('Invalid or duplicate root name')
        // Reject collisions already known in this worker without hydrating persistence.
        if (deleted.has(value.uuid) || suppliedUuid && Map.prototype.has.call(db.leaves, value.uuid)) throw new Error(`Leaf UUID already exists: ${value.uuid}`)
        value.created ??= {}
        if (!isRecord(value.created)) throw new TypeError('created must contain an object')
        value.created.on ??= Date.now()
        if (origin?.by != null) value.created.by ??= origin.by
        const leaf = createLeaf(value, isRoot)
        db.leaves.set(leaf.uuid, leaf)
        bindLeaf(leaf)
        queueIndex(leaf, undefined, origin)
        if (isRoot) names.set(JSON.stringify([root, leaf.name]), leaf.uuid)
        return leaf
    }
    function bindLeaf(leaf) {
        touchRevision(leaf)
        deferLeaf(leaf,handler)
        Object.defineProperty(leaf, Symbol.for("cocreate.deleteLeaf"), {value:()=>remove(leaf)})
        Object.defineProperty(leaf, Symbol.for("cocreate.isLiveLeaf"), {value:async()=>await getLeaf(leaf.uuid)===leaf})

        return leaf
    }
    function restoreLeaf(value){
        if (!belongs(value)) return undefined
        // Older persisted leaves used `root` for their tree name. Move that
        // internal marker so application documents can use `root` as data.
        if (value._tree === undefined && Object.hasOwn(db.config.roots, value.root)) {
            value._tree = value.root
            delete value.root
        }
        const structuralLeaf=structural(value._tree)
        if (structuralLeaf) {
            const existing = names.get(JSON.stringify([value._tree, value.name]))
            if (existing !== undefined && existing !== value.uuid)
                throw new Error(`Conflicting structural identity: ${value._tree}/${value.name}`)
        }
        const leaf=createLeaf(value,structuralLeaf)
        db.leaves.set(leaf.uuid,leaf)
        if(structuralLeaf)names.set(JSON.stringify([leaf._tree,leaf.name]),leaf.uuid)
        bindIndexRestore(leaf, keys => restoreIndexes(leaf, keys))
        initializeLeaf(leaf, insert)
        return bindLeaf(leaf)
    }
    if (db.leaves) { db.leaves.restore = data => restoreLeaf(data.object); db.leaves.belongs = belongs; db.leaves.deleted = deleted }

    async function getLeaf(id) {
        if (typeof id !== 'string' || !id || deleted.has(id)) return undefined
        const leaf = await db.leaves.get(id)
        return deleted.has(id) ? undefined : leaf
    }
    async function hasLeaf(uuid) {
        return (await getLeaf(uuid)) !== undefined
    }
    db.getLeaf = getLeaf
    db.readIndex = readIndex
    db.operation = beginOperation
    db.pendingIndex = pendingIndex

    async function remove(leaf, origin) {
        if(await getLeaf(leaf.uuid)!==leaf)throw Error('Leaf not found')
        const id=leaf.uuid
        deleted.set(id,leaf)
        db.leaves.delete(id)
        if (structural(leaf._tree)) names.delete(JSON.stringify([leaf._tree, leaf.name]))
        queueIndex(leaf, undefined, origin)
        return true
    }

    async function createMany(root, values, origin) {
        if (!Object.hasOwn(db.config.roots, root)) throw new Error(`Root is not configured: ${root}`)
        const leaves = []
        for (const value of values) leaves.push(await create(root, value, origin))
        return leaves
    }
    return { create, createMany, getLeaf, hasLeaf, awaitIndex,
        findRoot: async (root, name) => {
            const identity = JSON.stringify([root, name])
            const id = names.get(identity)
            if (id !== undefined) {
                const leaf = await getLeaf(id)
                if (leaf?._tree === root && leaf.name === name) return leaf
                if (names.get(identity) === id) names.delete(identity)
            }
            const index = readIndex('name', 'string')
            if (!index) return
            await attachDirectory(index)
            for await (const entry of index.scan(name, name)) {
                const leaf = await getLeaf(entry.uuid)
                if (leaf?._tree === root && leaf.name === name) return leaf
            }
        },
        listRoots: async root => {
            const result = []
            for (const [key, id] of names) if (JSON.parse(key)[0] === root) {
                const leaf = await getLeaf(id)
                if (leaf) result.push(leaf)
            }
            return result
        },
        matchesRoot: (target, leaf) => belongs(leaf) && leaf._tree === target,
        visitRange, visitRanges, visitLeaves, getLeaves: getLeaves.bind(db), remove,
        async hasRoot(root) {
            for (const leaf of Map.prototype.values.call(db.leaves)) if (leaf._tree === root) return true
            const index = readIndex('_tree', 'string')
            if (index) {
                await attachDirectory(index)
                for await (const entry of index.scan(root, root)) if (!deleted.has(entry.uuid)) return true
            }
            return false
        },
        async configureRoots(roots) {
            const activity = beginOperation()
            try {
                db.config.roots = structuredClone(roots)
                configurationDirty = true
                touchRevision(db.config)
                await storeChanges(undefined, undefined, configurationChanged())
            } finally { await activity.release() }
        },
        restoreLeaf, close, pendingIndex, get indexError() { return indexError }, operation: beginOperation, readIndex, getRootBranchRefs }
}
