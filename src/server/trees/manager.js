import { uuid, getValueFromObject } from '@cocreate/utils'
import { createLeaf, initializeLeaf, bindIndexRestore, hasIndexEntry, attachIndexEntry, indexValues, deferLeaf, reconcileLeaf, removeIndexedEntry, removeIndexedEntries, setEvaluationPaths } from './tree/leaves.js'
import getLeaves from './query.js'
import { Branches, isStructuralId } from './tree/branches.js'
import Root from './tree/root.js'
import { revision, touchRevision } from './revision.js'
import { binaryReferences } from './binary.js'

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

function indexTree(tree, branch, root, entry, local, leaves, rootRefs) {
    let index = tree.get(entry.key)
    if (!index) {
        const rootRef = rootRefs.find(ref => ref.key === entry.key)
        const rootDirectory = rootRef?.kind === 'root'
        index = new Branches(branch.length || Infinity, local, entry.key, branch.length || Infinity,
            rootDirectory ? undefined : rootRef?.uuid,
            { independent: !rootRef || rootDirectory })
        index.rootPolicy = root
        index.capacity.bytes = branch.bytes
        tree.set(entry.key, index)
        index.rootRef = rootRef ?? { key: entry.key, uuid: index.topBranch?.uuid }
        if (!rootRef) rootRefs.push(index.rootRef)
        index.resolveLeaf = async id => await leaves.get(id)
        if (!rootRef) {
            const directory = new Root(root, local, undefined, entry.key).bindSource(index)
            index.rootRef.uuid = directory.topBranch.uuid
            index.rootRef.kind = 'root'
        }
    }
    return index
}

async function insertEntry(tree, branch, root, entry, local, leaves, rootRefs) {
    const index = indexTree(tree, branch, root, entry, local, leaves, rootRefs)
    await attachDirectory(index)
    await entry.insert(index)
}

export async function attachDirectory(index) {
    if (index.directory) return index.directory
    index.directoryInitializing ??= index.rootRef?.kind === 'root'
        ? new Root(index.rootPolicy, index.local, index.rootRef.uuid, index.key).restoreSource(index, index.rootRef)
        : new Root(index.rootPolicy, index.local, undefined, index.key).attach(index)
    return index.directoryInitializing
}

export async function createManager({ db, owner, branch = db.config.branch, root = db.config.root, onIdle = () => {} }) {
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
    function pendingOrigin(uuid) {
        return pendingChanges[uuid]?.origin ?? inFlight[uuid]?.origin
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
    function submit(request) {
        owner.persistence.execute({ organizationId: owner.organizationId ?? owner.uuid,
            seed: owner.uuid, seeds: owner.seeds, path: owner.path, ...request })?.catch?.(() => {})
    }
    function storeChanges(leaves, branches, config) {
        for (const uuid in leaves) submit({ ...leaves[uuid], kind: 'leaf', uuid })
        for (const change of branches ?? []) submit(change)
        if (config) {
            db.config.updated = { on: Date.now() }
            submit({ operation: 'write', kind: 'sprout', uuid: owner.uuid, revision: touchRevision(db.config), data: db.config })
        }
    }
    for (const rootRef of db.config.indexes) {
        if (!rootRef || typeof rootRef.key !== 'string' || !isStructuralId(rootRef.uuid)) throw Error('Invalid root reference')
        if (db.tree.has(rootRef.key)) throw Error(`Duplicate index root reference for "${rootRef.key}"`)
        const rootDirectory = rootRef.kind === 'root'
        const tree = new Branches(branch.length || Infinity, db.local, rootRef.key, branch.length || Infinity,
            rootDirectory ? undefined : rootRef.uuid, { independent: rootDirectory })
        tree.rootPolicy = root
        tree.capacity.bytes = branch.bytes
        tree.rootRef = rootRef
        tree.resolveLeaf = async id => await db.leaves.get(id)
        if (rootRef.key !== '_tree') {
            tree.recoverRoot = () => recoverIndex(rootRef)
            tree.persistRoot = () => {
                syncRootRef(tree)
                storeChanges(undefined, db.local.takeChanges(tree), configurationChanged())
            }
        }
        db.tree.set(rootRef.key, tree)
    }
    const insert = entry => insertEntry(db.tree, branch, root, entry, db.local, db.leaves, db.config.indexes)
    async function insertEntries(entries) {
        const batches = new Map()
        for (const entry of entries) {
            const index = indexTree(db.tree, branch, root, entry, db.local, db.leaves, db.config.indexes)
            let batch = batches.get(index)
            if (!batch) batches.set(index, batch = [])
            batch.push(entry)
        }
        for (const index of batches.keys()) await attachDirectory(index)
        for (const [index, batch] of batches) await index.insertMany(batch)
    }
    async function flushLeaf(leaf, changedPaths, collectEntry, removeBatch, initialValues) {
        if (deleted.get(leaf.uuid) === leaf) {
            for (const entry of Object.values(await leaf.getIndex())) if (entry.tree) removeBatch.push(entry)
        } else {
            try { await reconcileLeaf(leaf, collectEntry, changedPaths, initialValues) }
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
                current.initialValues = record.initialValues
            }
            if (record.binaryDeletes?.length) {
                current.binaryDeletes ??= []
                for (const uuid of record.binaryDeletes)
                    if (!current.binaryDeletes.includes(uuid)) current.binaryDeletes.push(uuid)
            }
            if (current.paths === null || record.paths === null) current.paths = null
            else for (const path of record.paths) if (!current.paths.includes(path)) current.paths.push(path)
        }
    }
    function queueIndex(leaf, changedPaths, origin, initialValues, binaryDeletes) {
        touchRevision(leaf)
        enqueue(leaf, {
            operation: deleted.get(leaf.uuid) === leaf ? 'delete' : 'write',
            revision: leaf[revision],
            origin,
            paths: changedPaths === undefined ? null : [...changedPaths],
            initialValues,
            ...(binaryDeletes?.size ? { binaryDeletes: [...binaryDeletes] } : {})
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
            const removeBatch=[]
            for (const {leaf,record,changedPaths} of batch) await flushLeaf(leaf,changedPaths,collectEntry,removeBatch,record.initialValues)
            if (removeBatch.length) await removeIndexedEntries(removeBatch)
            if (insertBatch.length) await insertEntries(insertBatch)
            syncRootRefs()
            const leaves = Object.create(null)
            for (const { leaf, record } of batch) {
                // A newer mutation has its own pending reconciliation. Do not certify it here.
                if (pendingChanges[leaf.uuid] || leaf[revision] !== record.revision) {
                    // Reconcile the entire leaf again: asynchronous index work may
                    // have observed more than one mutation during this batch.
                    enqueue(leaf, { operation: deleted.get(leaf.uuid) === leaf ? 'delete' : 'write',
                        revision: leaf[revision], origin: pendingChanges[leaf.uuid]?.origin ?? record.origin, paths: null,
                        binaryDeletes: record.binaryDeletes }, true)
                    continue
                }
                const retainedBinaryReferences = record.operation === 'write' ? binaryReferences(leaf) : undefined
                const binaryDeletes = record.binaryDeletes?.filter(uuid => !retainedBinaryReferences?.has(uuid))
                leaves[leaf.uuid] = { operation: record.operation, revision: record.revision, ...record.origin,
                    ...(binaryDeletes?.length ? { binaryDeletes } : {}),
                    ...(record.operation === 'write' ? { data: leaf } : {}) }
            }
            storeChanges(leaves, db.local?.takeChanges(), configurationChanged())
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
    function syncRootRef(tree) {
        const ref = tree.rootRef
        const topBranch = tree.directory ? tree.directory.topBranch : tree.topBranch
        const metadata = tree.directory ? tree.directory.metadata() :
            { count: topBranch.length, min: topBranch.firstValue, max: topBranch.lastValue }
        if (ref.kind === 'root' && ref.uuid !== topBranch.uuid)
            throw Error(`Root identity changed for ${ref.key}: ${ref.uuid} -> ${topBranch.uuid}`)
        if (ref.uuid !== topBranch.uuid || ref.count !== metadata.count ||
            !Object.is(ref.min, metadata.min) || !Object.is(ref.max, metadata.max)) {
            Object.assign(ref, { uuid: topBranch.uuid, ...(tree.directory && { kind: 'root' }), ...metadata })
            configurationDirty = true
            touchRevision(db.config)
        }
    }

    function syncRootRefs() {
        for (const tree of db.tree.values())
            if (tree.initialized && (tree.directory || tree.topBranch)) syncRootRef(tree)
    }

    async function recoverIndex(ref) {
        const catalog = readIndex('_tree')
        if (!catalog ||
            !Number.isSafeInteger(ref.count) || !Number.isSafeInteger(catalog.rootRef.count)) return
        const ids = new Set()
        for await (const entry of catalog.scan()) ids.add(entry.uuid)
        if (ids.size !== catalog.rootRef.count) return

        const entries = []
        for (const id of ids) {
            const leaf = await getLeaf(id)
            if (!leaf) return
            const values = indexValues(leaf)
            if (!values.has(ref.key)) continue
            const value = values.get(ref.key)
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

    function getRootRefs(includeBranches = true) {
        return db.config.indexes.map(rootRef => {
            const index = db.tree.get(rootRef.key)
            const topBranch = index?.initialized ? index.topBranch : undefined
            if (index?.directory) return { ...rootRef, seed: owner.uuid,
                ...index.directory.metadata(),
                ...(includeBranches && { branches: index.directory.residentReferences() }) }
            return { ...rootRef, seed: owner.uuid,
                count: topBranch?.length ?? rootRef.count,
                min: topBranch ? topBranch.firstValue : rootRef.min,
                max: topBranch ? topBranch.lastValue : rootRef.max,
                ...(includeBranches && { branches: topBranch?.branches?.map(branch => index.reference(branch)) ?? [] }) }
        })
    }

    function readIndex(key) { return db.tree.get(key) }

    async function restoreIndexes(leaf, keys) {
        const values = keys === undefined ? indexValues(leaf) : undefined
        for (const key of keys ?? values.keys()) {
            if (key === 'uuid' || hasIndexEntry(leaf, key)) continue
            const value = values ? values.get(key) : getValueFromObject(leaf, key)
            const index = readIndex(key)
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
        syncRootRefs()
        const branches = db.local?.takeChanges()
        const config = configurationChanged()
        storeChanges(undefined, branches, config)
    }

    async function visitRange(key, { min, max, branchUuid } = {}, visit) {
        return visitRanges(key, [{ min, max, branchUuid }], visit)
    }

    async function visitRanges(key, ranges, visit) {
        if (typeof visit !== 'function') throw new TypeError('visit must be a function')
        const index = db.tree.get(key)
        if (!index || !ranges?.length) return 0
        await attachDirectory(index)
        let count = 0
        for (const range of ranges) {
            const selected = range.branchUuid !== undefined && range.branchUuid !== null
            const branch = selected
                ? await index.directory.findTerminal(range.branchUuid, range.min, range.max)
                : undefined
            if (selected && !branch) continue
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


    function residentSeed(seed, name) {
        for (const leaf of Map.prototype.values.call(db.leaves))
            if (leaf._tree === seed && leaf.name === name && !deleted.has(leaf.uuid)) return leaf
    }
    const structural = seed => Object.keys(db.config.seeds[seed] ?? {}).length > 0
    const treeOf = value => value._tree ?? value.root
    const belongs = value => value.parent === db.config.parent && Object.hasOwn(db.config.seeds, treeOf(value))
    async function acceptBinaries(incomingBinaries) {
        if (!incomingBinaries?.binaries?.length) return
        for (const { uuid, data } of incomingBinaries.binaries) {
            const accepted = await owner.persistence.execute({ operation: 'write', kind: 'binary',
                organizationId: owner.organizationId ?? owner.uuid, seeds: owner.seeds, uuid, data })
            if (accepted?.accepted !== true) throw new Error(`Binary resource write was not accepted: ${uuid}`)
        }
    }
    function prepareCreate(seed, value, origin, incomingBinaries) {
        if (!isRecord(value)) throw new TypeError(`${seed} must contain an object`)
        const suppliedUuid = value.uuid != null
        value._tree = seed
        if (db.config.parent !== undefined) value.parent = db.config.parent
        else delete value.parent
        value.uuid ??= uuidValue()
        const isSeed = structural(seed)
        if (isSeed && (typeof value.name !== 'string' || !value.name || residentSeed(seed, value.name))) throw Error('Invalid or duplicate seed name')
        // Reject collisions already known in this worker without hydrating persistence.
        if (deleted.has(value.uuid) || suppliedUuid && Map.prototype.has.call(db.leaves, value.uuid)) throw new Error(`Leaf UUID already exists: ${value.uuid}`)
        value.created ??= {}
        if (!isRecord(value.created)) throw new TypeError('created must contain an object')
        value.created.on ??= Date.now()
        if (origin?.by != null) value.created.by ??= origin.by
        const evaluationPaths = []
        const initialValues = indexValues(value, '', evaluationPaths, incomingBinaries)
        setEvaluationPaths(value, evaluationPaths)
        return initialValues
    }
    async function create(seed, value, origin, initialValues, suppliedUuid, incomingBinaries) {
        if (initialValues === undefined) {
            suppliedUuid = isRecord(value) && value.uuid != null
            initialValues = prepareCreate(seed, value, origin, incomingBinaries)
        }
        else if (!(initialValues instanceof Map)) throw new TypeError('invalid prepared Leaf index values')
        const isSeed = structural(seed)
        if (isSeed && (typeof value.name !== 'string' || !value.name || residentSeed(seed, value.name))) throw Error('Invalid or duplicate seed name')
        if (deleted.has(value.uuid) || suppliedUuid && Map.prototype.has.call(db.leaves, value.uuid)) throw new Error(`Leaf UUID already exists: ${value.uuid}`)
        if (incomingBinaries?.binaries?.length) {
            await acceptBinaries(incomingBinaries)
            if (isSeed && (typeof value.name !== 'string' || !value.name || residentSeed(seed, value.name))) throw Error('Invalid or duplicate seed name')
            if (deleted.has(value.uuid) || suppliedUuid && Map.prototype.has.call(db.leaves, value.uuid)) throw new Error(`Leaf UUID already exists: ${value.uuid}`)
        }
        const leaf = createLeaf(value, isSeed)
        db.leaves.set(leaf.uuid, leaf)
        bindLeaf(leaf)
        queueIndex(leaf, undefined, origin, initialValues)
        return leaf
    }
    function bindLeaf(leaf) {
        touchRevision(leaf)
        deferLeaf(leaf,handler)
        Object.defineProperty(leaf, Symbol.for("cocreate.deleteLeaf"), {value:()=>remove(leaf)})
        Object.defineProperty(leaf, Symbol.for("cocreate.isLiveLeaf"), {value:async()=>await getLeaf(leaf.uuid)===leaf})

        return leaf
    }
    function restoreLeaf(resource){
        const value = resource.object
        if (!belongs(value)) return undefined
        // Older persisted leaves used `root` for their tree name. Move that
        // internal marker so application documents can use `root` as data.
        if (value._tree === undefined && Object.hasOwn(db.config.seeds, value.root)) {
            value._tree = value.root
            delete value.root
        }
        const structuralLeaf=structural(value._tree)
        if (structuralLeaf) {
            const existing = residentSeed(value._tree, value.name)?.uuid
            if (existing !== undefined && existing !== value.uuid)
                throw new Error(`Conflicting structural identity: ${value._tree}/${value.name}`)
        }
        const leaf=createLeaf(value,structuralLeaf)
        if (resource.evaluate?.length) setEvaluationPaths(leaf, resource.evaluate)
        db.leaves.set(leaf.uuid,leaf)
        bindIndexRestore(leaf, keys => restoreIndexes(leaf, keys))
        initializeLeaf(leaf, insert)
        return bindLeaf(leaf)
    }
    if (db.leaves) { db.leaves.restore = data => restoreLeaf(data); db.leaves.belongs = belongs; db.leaves.deleted = deleted }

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
        const binaryDeletes = binaryReferences(leaf)
        deleted.set(id,leaf)
        db.leaves.delete(id)
        queueIndex(leaf, undefined, origin, undefined, binaryDeletes)
        return true
    }

    async function createMany(seed, values, origin, incomingBinaries, suppliedUuids) {
        if (!Object.hasOwn(db.config.seeds, seed)) throw new Error(`Seed is not configured: ${seed}`)
        const prepared = []
        const names = structural(seed) ? new Set() : undefined
        for (let index = 0; index < values.length; index++) {
            const value = values[index]
            if (names?.has(value?.name)) throw new Error('Invalid or duplicate seed name')
            names?.add(value?.name)
            const binaries = incomingBinaries?.get(index) ?? false
            prepared.push(prepareCreate(seed, value, origin, binaries))
        }
        const leaves = []
        for (let index = 0; index < values.length; index++) {
            const value = values[index]
            leaves.push(await create(seed, value, origin, prepared[index], suppliedUuids?.has(value.uuid), incomingBinaries?.get(index) ?? false))
        }
        return leaves
    }
    return { create, createMany, acceptBinaries, getLeaf, hasLeaf, awaitIndex, pendingOrigin,
        *residentLeaves(seed) {
            if (structural(seed)) for (const leaf of Map.prototype.values.call(db.leaves))
                if (leaf._tree === seed && !deleted.has(leaf.uuid)) yield leaf
        },
        matchesSeed: (target, leaf) => belongs(leaf) && leaf._tree === target,
        visitRange, visitRanges, visitLeaves, getLeaves: getLeaves.bind(db), remove,
        async hasSeed(seed) {
            for (const leaf of Map.prototype.values.call(db.leaves)) if (leaf._tree === seed) return true
            const index = readIndex('_tree')
            if (index) {
                await attachDirectory(index)
                for await (const entry of index.scan(seed, seed)) if (!deleted.has(entry.uuid)) return true
            }
            return false
        },
        async configureSeeds(seeds) {
            const activity = beginOperation()
            try {
                db.config.seeds = structuredClone(seeds)
                configurationDirty = true
                touchRevision(db.config)
                storeChanges(undefined, undefined, configurationChanged())
            } finally { await activity.release() }
        },
        restoreLeaf, close, pendingIndex, get indexError() { return indexError }, operation: beginOperation, readIndex, getRootRefs }
}
