import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import DB, { Tree } from '@cocreate/db'
import * as api from '@cocreate/db'
import { Tree as TreeSubpath } from '@cocreate/db/tree'
import { treeContexts } from '../src/server/trees/tree/context.js'
import { databaseRuntimes } from '../src/server/context.js'
import { persistencePath } from '../src/server/persistence/index.js'
import { waitForIndex } from './benchmarks/shared/wait-for-index.mjs'
import { MemoryDisk } from '../test-support/memory-disk.mjs'

const payload = { organizationId: 'public-org', storage: 'test', database: 'app', array: 'items' }
const primaryTree = (runtime, scope) => {
    const uuid = persistencePath({ operation: 'read', kind: 'sprout', organizationId: scope.organizationId, seeds: scope })
    return runtime.trees.organizations.get(scope.organizationId)?.trees.get(uuid)
}

test('DB execution sends by default and preserves explicit local-only execution', async () => {
    const delivered = []
    const db = await DB.init({ send: async result => delivered.push(result) }, { prompt: false, persistence: false })
    try {
        const request = { ...payload, uuid: 'request', response: true, object: { uuid: 'transport-record' } }
        const result = await db.execute({ ...request, execute: 'db.object.create' })
        assert.equal(result.success, true, result.error?.join('; '))
        assert.equal(result.execute, 'db.object.create')
        assert.equal(result.uuid, 'request')
        assert.equal('response' in result, false)
        assert.deepEqual(delivered, [{ ...result, broadcastSender: false }])
        const read = await db.execute({ ...payload, execute: 'db.object.read', uuid: 'read-request', object: { uuid: 'transport-record' } })
        assert.equal(read.success, true)
        assert.equal(delivered.length, 1)
        const update = await db.execute({ ...payload, execute: 'db.object.update', uuid: 'update-request', object: { uuid: 'transport-record', value: 2 } })
        assert.equal(update.success, true)
        assert.equal(delivered.length, 2)
        assert.equal(delivered[1].uuid, 'update-request')
        const local = await db.execute({ ...payload, execute: 'db.object.read', object: { uuid: 'transport-record' } }, { send: false })
        assert.equal(local.object.length, 1)
        assert.equal(delivered.length, 2)
        assert.equal((await db.execute({ ...request, execute: 'object.read' }, { send: true })).success, false)
    } finally { await db.trees.close() }
})

test('public persistence dispatch transfers binary bytes only at canonical resource scope', async () => {
    const db = await DB.init({}, { prompt: false, persistence: new MemoryDisk() })
    try {
        const data = Uint8Array.from([0, 7, 255, 9])
        const scope = { ...payload, seeds: { storage: payload.storage, database: payload.database, array: payload.array } }
        const write = await db.execute({ ...scope, execute: 'db.persistence.write', kind: 'binary', uuid: 'binary-api', data }, { send: false })
        assert.equal(write.success, true, write.error?.join('; '))
        const read = await db.execute({ ...scope, execute: 'db.persistence.read', kind: 'binary', uuid: 'binary-api', bytes: true }, { send: false })
        assert.equal(read.success, true, read.error?.join('; '))
        assert.deepEqual([...read.data], [...data])
        const list = await db.execute({ ...scope, execute: 'db.persistence.list', kind: 'binary' }, { send: false })
        assert.equal(list.success, false)
        assert.match(list.error?.[0] ?? '', /Unsupported persistence list kind/)
    } finally { await db.trees.close(); await db.persistence.idle() }
})

test('public DB persistence exposes a replaceable storage executor', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-public-storage-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const db = await DB.init({}, { prompt: false, config: { persistence: { path: directory } } })
    const calls = []
    try {
        assert.equal(typeof db.persistence.storage.execute, 'undefined')
        db.persistence.storage.execute = async request => {
            calls.push(request)
            return Uint8Array.from([6, 7, 8])
        }
        const response = await db.persistence.execute({
            ...payload, operation: 'read',
            kind: 'binary', uuid: 'public-storage', bytes: true, position: 2, length: 3,
            seed: 'public-org/test/app/items/sprout.json',
            seeds: { storage: 'test', database: 'app', array: 'items' } })
        assert.deepEqual([...response], [6, 7, 8])
        assert.equal(calls.length, 1)
        assert.equal(calls[0].organizationId, payload.organizationId)
        assert.equal(calls[0].position, 2)
        assert.equal(calls[0].length, 3)

        const replacement = Uint8Array.from([9, 10])
        db.persistence.storage.execute = async request => {
            calls.push(request)
            return replacement
        }
        const second = await db.persistence.execute({
            ...payload, operation: 'read',
            kind: 'binary', uuid: 'public-storage-replaced', bytes: true,
            seed: 'public-org/test/app/items/sprout.json',
            seeds: { storage: 'test', database: 'app', array: 'items' } })
        assert.equal(second, replacement)
        assert.equal(calls.length, 2)
    } finally {
        await db.trees.close()
        await db.persistence.idle()
    }
})

test('public binary persistence dispatch forwards optional byte range fields', async () => {
    const received = []
    const persistence = { async execute(request) { received.push(request); return Uint8Array.from([4, 5]) }, async idle() {} }
    const db = await DB.init({}, { prompt: false, persistence })
    try {
        const response = await db.execute({ ...payload, execute: 'db.persistence.read', kind: 'binary', uuid: 'range-api',
            bytes: true, position: 7, length: 2 }, { send: false })
        assert.equal(response.success, true, response.error?.join('; '))
        assert.deepEqual([...response.data], [4, 5])
        assert.equal(received.length, 1)
        assert.equal(received[0].operation, 'read')
        assert.equal(received[0].kind, 'binary')
        assert.equal(received[0].position, 7)
        assert.equal(received[0].length, 2)
    } finally { await db.trees.close(); await db.persistence.idle() }
})

test('resolved mutation dispatch omits unchanged records and preserves resolved batch semantics', async () => {
    const delivered = []
    const db = await DB.init({ send: async request => delivered.push(JSON.parse(JSON.stringify(request))) }, {
        prompt: false, persistence: false
    })
    const scope = { organizationId: 'resolved-dispatch-org', storage: 'test', database: 'app', array: 'items', uuid: 'resolved-request' }
    try {
        const created = await db.execute({ ...scope, execute: 'db.object.create', object: [
            { uuid: 'resolved-a', group: 'filter', value: 1 },
            { uuid: 'resolved-b', group: 'filter', value: 2 },
            { uuid: 'filter-a', group: 'same', value: 4 },
            { uuid: 'filter-b', group: 'same', value: 4 }
        ] })
        assert.equal(created.success, true, created.error?.join('; '))
        await waitForIndex(databaseRuntimes.get(db))
        assert.deepEqual(delivered.at(-1).object.map(({ uuid }) => uuid), ['resolved-a', 'resolved-b', 'filter-a', 'filter-b'])

        delivered.length = 0
        const uuidUnchanged = await db.execute({ ...scope, execute: 'db.object.update', object: { uuid: 'resolved-a', value: 1 } })
        assert.equal(uuidUnchanged.success, true)
        assert.equal(uuidUnchanged.object[0].value, 1)
        assert.equal(uuidUnchanged.$update.length, 1)
        assert.equal(delivered.length, 0)

        const filterUnchanged = await db.execute({ ...scope, execute: 'db.object.update',
            filter: { query: { group: 'same' }, limit: 0 }, object: { value: 4 } })
        assert.equal(filterUnchanged.success, true)
        assert.deepEqual(filterUnchanged.object.map(({ uuid }) => uuid), ['filter-a', 'filter-b'])
        assert.equal(filterUnchanged.$update.length, 2)
        assert.equal(delivered.length, 0)

        const upsertUnchanged = await db.execute({ ...scope, execute: 'db.object.update', upsert: true,
            object: { uuid: 'resolved-a', value: 1 } })
        assert.equal(upsertUnchanged.success, true)
        assert.equal(upsertUnchanged.$update.length, 1)
        assert.equal(delivered.length, 0)

        const mixed = await db.execute({ ...scope, execute: 'db.object.update', object: [
            { uuid: 'resolved-a', value: 3 }, { uuid: 'resolved-b', value: 2 }
        ] })
        assert.equal(mixed.success, true)
        assert.equal(mixed.object.length, 2)
        assert.equal(mixed.$update.length, 2)
        assert.deepEqual(delivered.at(-1).$update.map(({ uuid }) => uuid), ['resolved-a'])

        const updatedOn = Date.now() + 1000
        await db.execute({ ...scope, execute: 'db.object.update', $update: [
            { uuid: 'resolved-b', value: 5, 'updated.on': updatedOn }
        ] })
        assert.equal(delivered.at(-1).$update[0].uuid, 'resolved-b')
        assert.equal(delivered.at(-1).$update[0]['updated.on'], updatedOn)

        const updatedMetadata = { on: updatedOn + 1, by: 'origin' }
        await db.execute({ ...scope, execute: 'db.object.update', $update: [
            { uuid: 'resolved-b', value: 6, updated: updatedMetadata }
        ] })
        assert.deepEqual(delivered.at(-1).$update[0].updated, updatedMetadata)

        const upsertCreated = await db.execute({ ...scope, execute: 'db.object.update', upsert: true,
            object: { uuid: 'resolved-upsert', value: 8 } })
        assert.equal(upsertCreated.execute, 'db.object.update')
        assert.equal(delivered.at(-1).execute, 'db.object.create')
        assert.equal(delivered.at(-1).object[0].uuid, 'resolved-upsert')
        assert.equal('upsert' in delivered.at(-1), false)

        const noMatch = await db.execute({ ...scope, execute: 'db.object.update',
            filter: { query: { group: 'missing' }, limit: 0 }, object: { value: 9 } })
        assert.equal(noMatch.success, true)
        assert.equal(delivered.at(-1).object[0].uuid, 'resolved-upsert')

        for (const [uuid, array] of [['primary-alpha', 'alpha'], ['primary-beta', 'beta']])
            await db.execute({ ...scope, array, execute: 'db.object.create', object: { uuid, marker: 'multi', value: 1 } })
        await waitForIndex(databaseRuntimes.get(db))
        const multiplePrimaries = await db.execute({ ...scope, array: undefined, execute: 'db.object.update',
            filter: { query: { marker: 'multi' }, limit: 0 }, object: { value: 2 } })
        assert.equal(multiplePrimaries.object.length, 2)
        assert.deepEqual(delivered.at(-1).$update.map(({ uuid }) => uuid), ['primary-alpha', 'primary-beta'])

        await db.execute({ ...scope, execute: 'db.object.create', object: [
            { uuid: 'partial-a', value: 1 }, { uuid: 'partial-b', value: 1 }
        ] })
        const partial = await db.execute({ ...scope, execute: 'db.object.update', object: [
            { uuid: 'partial-a', value: 2 }, { uuid: 'partial-b', $update: { $set: { uuid: 'forbidden' } } }
        ] })
        assert.equal(partial.success, false)
        assert.deepEqual(delivered.at(-1).$update.map(({ uuid }) => uuid), ['partial-a'])
        assert.equal(delivered.at(-1).uuid, scope.uuid)
        assert.equal('filter' in delivered.at(-1), false)
        assert.equal('upsert' in delivered.at(-1), false)
    } finally { await db.trees.close() }
})

test('DB executes directly without subscribing to execute notifications', async () => {
    const server = new EventEmitter()
    const db = await DB.init(server, { prompt: false, persistence: false })
    const event = "$startsWith('db.')"
    try {
        assert.equal(server.listenerCount(event), 0)
        assert.equal(server.listenerCount('telemetry'), 1)
        assert.equal(server.listenerCount('clientDisconnected'), 1)
        const create = await db.execute({ ...payload, execute: 'db.object.create', object: { uuid: 'namespaced', value: 1 } })
        assert.equal(create.success, true, create.error?.join('; '))
        assert.equal(create.execute, 'db.object.create')
        assert.equal(create.object[0].value, 1)

        const response = { ...payload, execute: 'db.object.update', success: true, object: { uuid: 'namespaced', value: 2 } }
        assert.equal(server.emit(event, response), false)
        const read = await db.execute({ ...payload, execute: 'object.read', object: { uuid: 'namespaced' } })
        assert.equal(read.execute, 'object.read')
        assert.equal(read.object[0].value, 1)
    } finally { await db.trees.close() }
    assert.equal(server.listenerCount(event), 0)
})

test('DB leaves namespaced request dispatch to Socket and preserves event notifications', async () => {
    const server = new EventEmitter()
    const db = await DB.init(server, { prompt: false, persistence: false })
    const event = "$startsWith('db.')"
    const notifications = []
    const request = { ...payload, execute: 'db.object.create', object: { uuid: 'namespaced', value: 1 } }
    try {
        assert.equal(server.listenerCount(event), 0)
        server.on('db.object.create', value => notifications.push(value))
        server.emit('db.object.create', request)
        assert.deepEqual(notifications, [request])
        const read = await db.execute({ ...payload, execute: 'db.object.read', object: { uuid: 'namespaced' } }, { send: false })
        assert.equal(read.success, true)
        assert.equal(read.object.length, 0)
    } finally { await db.trees.close() }
    assert.equal(server.listenerCount(event), 0)
})

test('DB.init is the only DB constructor and returns the thin public interface', async () => {
    assert.equal(typeof DB, 'object')
    assert.deepEqual(Object.keys(DB), ['init'])
    assert.deepEqual(Object.keys(api).sort(), ['Tree', 'default'])
    assert.equal(Tree, TreeSubpath)
    const db = await DB.init({}, { prompt: false, persistence: false })
    try {
        assert.deepEqual(Object.keys(db).sort(), ['availableMemory', 'config', 'execute', 'getOrganization', 'getOrganizationId', 'organizations', 'persistence', 'trees'])
        assert.ok(Number.isFinite(db.availableMemory) && db.availableMemory > 0)
        assert.deepEqual(Object.keys(db.organizations), ['get'])
        const tree = await db.organizations.get(payload.organizationId)
        assert.notEqual(await db.getOrganization({ uuid: payload.organizationId }), tree)
        const missing = await db.getOrganization({})
        assert.equal(missing.serverOrganization, false)
        assert.match(missing.error, /organizationId UUID is required/)
        assert.equal(Object.getPrototypeOf(tree), Object.prototype)
        assert.equal(typeof tree.db.execute, 'function')
        assert.equal(typeof tree.db.seeds.get, 'function')
        for (const key of ['execute', 'harvest', 'close', 'treeConfiguration', 'dispatch', 'path', 'persistenceResource'])
            assert.equal(key in tree, false, `${key} belongs to DB internals or the organization DB namespace`)
        assert.equal('prune' in tree, false)
        assert.deepEqual(db.config.harvest, { enabled: true, startAt: 75, stopAt: 50 })
        assert.deepEqual(db.config.capacity, { enabled: true, rejectAt: 85, resumeAt: 80 })
        assert.equal('memory' in db.config, false)
        assert.notEqual(tree, await db.organizations.get(payload.organizationId))
        const created = await db.execute({ ...payload, execute: 'object.create', object: { value: 1 } })
        assert.equal(created.success, true)
        const primary = primaryTree(databaseRuntimes.get(db), payload)
        assert.ok(primary instanceof Tree)
        assert.equal((await primary.leaves.get(created.object[0].uuid)).value, 1)
        await waitForIndex(databaseRuntimes.get(db))
        assert.equal(databaseRuntimes.get(db).trees.organizations.get(payload.organizationId).trees.get(primary.uuid), primary)
    } finally { await databaseRuntimes.get(db).trees.close() }
})

test('each primary Tree owns replaceable stateless execute and planner functions', async () => {
    const db = await DB.init({}, { prompt: false, persistence: false })
    try {
        const created = await db.execute({ ...payload, execute: 'object.create', object: { value: 'planned' } })
        assert.equal(created.success, true)
        const organization = await db.organizations.get(payload.organizationId)
        const tree = primaryTree(databaseRuntimes.get(db), payload)
        const neighbor = await db.execute({ ...payload, array: 'neighbor', execute: 'object.create', object: { value: 'other' } })
        const other = primaryTree(databaseRuntimes.get(db), { ...payload, array: 'neighbor' })
        assert.notEqual(tree, other)
        assert.equal(tree.execute, other.execute)
        assert.equal(tree.planner, other.planner)
        for (const key of ['getLeaf', 'createLeaf', 'updateLeaf', 'removeLeaf', 'getPrimaryBranch', 'getLeaves', 'range', 'branches', 'pendingIndexCount'])
            assert.equal(key in tree, false, `${key} is internal or belongs to Organization`)
        assert.deepEqual(tree.seeds, { storage: 'test', database: 'app', array: 'items' })
        const execute = tree.execute
        let calls = 0
        tree.execute = async function(request) { calls++; return execute.call(this, request) }
        await waitForIndex(databaseRuntimes.get(db))
        const planner = tree.planner
        let planned = 0
        tree.planner = (branch, query, filter) => { planned++; return planner(branch, query, filter) }
        const read = await db.execute({ ...payload, execute: 'object.read', filter: { query: { value: 'planned' } } })
        assert.equal(read.success, true, read.error?.join('; '))
        assert.equal(read.object[0].uuid, created.object[0].uuid)
        assert.equal(planned, 1)
        assert.equal(calls, 1)
    } finally { await databaseRuntimes.get(db).trees.close() }
})

test('standalone Tree executes CRUD and exposes configuration flags', async () => {
    const tree = new Tree()
    tree.persistence = new MemoryDisk()
    await tree.init({ uuid: 'standalone/test/app/items/sprout.json', organizationId: 'standalone',
        persistenceSeeds: { storage: 'test', database: 'app', array: 'items' },
        seeds: { object: {} }, branch: { length: 4 }, root: { length: 8 }, diskFirst: true })
    try {
        assert.deepEqual(tree.config.branch, { length: 4, bytes: 0 })
        assert.deepEqual(tree.config.root, { length: 8, bytes: 0 })
        assert.equal(tree.config.diskFirst, true)
        tree.setDiskFirst(false)
        assert.equal(tree.config.diskFirst, false)
        const created = await tree.execute({ execute: 'object.create', object: { value: 1 } })
        const uuid = created.object[0].uuid
        assert.equal((await tree.execute({ execute: 'object.update', object: { uuid, '$inc.value': 1 } })).object[0].value, 2)
        assert.equal(typeof tree.persist, 'undefined')
        assert.equal((await tree.execute({ execute: 'object.delete', object: { uuid } })).success, true)
        assert.equal((await tree.execute({ execute: 'object.read', object: { uuid } })).object.length, 0)
    } finally { await tree.close() }
})

test('each worker context owns an independent local DB through the thin API', async () => {
    const instances = await Promise.all(Array.from({ length: 3 }, () => DB.init({
        isPrimary: false, isWorker: true,
        send() { throw Error('DB must not forward') }
    }, { prompt: false, persistence: false })))
    try {
        const organizations = []
        for (const [value, db] of instances.entries()) {
            assert.deepEqual(Object.keys(db).sort(), ['availableMemory', 'config', 'execute', 'getOrganization', 'getOrganizationId', 'organizations', 'persistence', 'trees'])
            const created = await db.execute({ ...payload, execute: 'object.create', object: { uuid: 'same-id', value } })
            assert.equal(created.success, true)
            const organization = await db.organizations.get(payload.organizationId)
            organizations.push(organization)
            const tree = primaryTree(databaseRuntimes.get(db), payload)
            assert.ok(tree instanceof Tree)
            assert.equal((await tree.leaves.get('same-id')).value, value)
        }
        assert.equal(new Set(organizations).size, 3)
        await databaseRuntimes.get(instances[0]).trees.close()
        for (const value of [1, 2]) {
            const read = await instances[value].execute({ ...payload, execute: 'object.read', object: { uuid: 'same-id' } })
            assert.equal(read.object[0].value, value)
        }
    } finally { await Promise.all(instances.map(db => databaseRuntimes.get(db).trees.close())) }
})

test('concurrent organization lookups reuse one partition and closing releases its Trees', async () => {
    const db = await DB.init({}, { prompt: false, persistence: false })
    const { trees } = databaseRuntimes.get(db)
    try {
        let initializations = 0
        const initialize = trees.initializeOrganization.bind(trees)
        trees.initializeOrganization = (...args) => { initializations++; return initialize(...args) }
        const records = await Promise.all(Array.from({ length: 32 }, () => db.organizations.get('same-org')))
        assert.equal(new Set(records).size, 32, 'organization lookups return fresh documents')
        const partition = trees.organizations.get('same-org')
        assert.equal(initializations, 1, 'tree infrastructure initializes once under concurrent requests')
        assert.equal(partition.trees.size, 1, 'only the organization tree is initialized')

        const result = await db.execute({ ...payload, organizationId: 'same-org', execute: 'object.create', object: {} })
        assert.equal(result.success, true, result.error?.join('; '))
        assert.ok([...partition.trees.values()].some(tree => tree.config.parent === result.object[0].parent))
        await trees.close('same-org')
        assert.equal(trees.organizations.has('same-org'), false)
        assert.equal(partition.trees.size, 0)
        const recreated = await db.organizations.get('same-org')
        assert.equal(recreated.uuid, 'same-org')
        assert.notEqual(trees.organizations.get('same-org'), partition)
    } finally { await db.trees.close() }
})

test('Tree read ports and standalone close work as detached function references', async () => {
    const tree = new Tree()
    await tree.init({ uuid: 'standalone', seeds: { object: {} } })
    const close = tree.close
    try {
        assert.throws(() => { tree.persistence = {} }, /must expose execute/)
        assert.equal((await tree.execute({ execute: 'object.create', object: [null] })).success, false)
        const created = await tree.execute({ execute: 'object.create', object: { value: 'direct' } })
        const get = tree.leaves.get
        const has = tree.leaves.has
        assert.equal((await get(created.object[0].uuid)).value, 'direct')
        assert.equal(await has(created.object[0].uuid), true)
        assert.deepEqual(tree.config.seeds, { object: {} })
    } finally { await close() }
})


test('resident reads preserve the request, pagination, and custom planner metadata', async () => {
    const db = await DB.init({}, { prompt: false, persistence: false })
    const runtime = databaseRuntimes.get(db)
    try {
        const created = await db.execute({ ...payload, execute: 'db.object.create', object: [
            { uuid: 'resident-1', profile: { region: 'west' }, status: 'active' },
            { uuid: 'resident-2', profile: { region: 'west' }, status: 'active' },
            { uuid: 'resident-3', profile: { region: 'east' }, status: 'active' }
        ] })
        assert.equal(created.success, true, created.error?.join('; '))
        await waitForIndex(runtime)
        const primary = primaryTree(runtime, payload)
        const filter = Object.freeze({ query: { 'profile.region': 'west', status: 'active' }, limit: 1 })
        const request = Object.freeze({ ...payload, execute: 'db.object.read', filter, timeStamp: 'provided' })
        const result = await db.execute(request)
        assert.equal(result.success, true, result.error?.join('; '))
        assert.equal(result.execute, request.execute)
        assert.equal(result.timeStamp, 'provided')
        assert.equal(result.filter.count, 2)
        assert.equal(result.object.length, 1)
        assert.equal(filter.count, undefined)
        assert.equal(request.object, undefined)

        const planner = primary.planner
        let calls = 0
        primary.planner = (branch, query, filter) => {
            calls++
            assert.ok(branch.fields.some(field => field.key === 'profile.region' && Array.isArray(field.branches)))
            return planner(branch, query, filter)
        }
        const repeat = await db.execute(request)
        assert.equal(repeat.success, true, repeat.error?.join('; '))
        assert.equal(repeat.filter.count, 2)
        assert.equal(repeat.object[0].uuid, result.object[0].uuid)
        assert.equal(calls, 1)
    } finally { await db.trees.close() }
})

test('Organization eviction waits for active runtime and scoped requests', async () => {
    const db = await DB.init({}, { prompt: false, persistence: false })
    const runtime = databaseRuntimes.get(db)
    const gates = new Map(['runtime', 'scoped'].map(uuid => [uuid, {
        entered: Promise.withResolvers(), release: Promise.withResolvers()
    }]))
    try {
        const created = await db.execute({ ...payload, execute: 'object.create', object: { name: 'held' } })
        assert.equal(created.success, true, created.error?.join('; '))
        const organization = await db.organizations.get(payload.organizationId)
        const tree = primaryTree(runtime, payload)
        const execute = tree.execute
        tree.execute = async function(request) {
            const gate = gates.get(request.uuid)
            if (gate) {
                gate.entered.resolve()
                await gate.release.promise
                if (request.uuid === 'scoped') throw Error('scoped read failed')
            }
            return execute.call(this, request)
        }
        const request = { ...payload, execute: 'object.read', object: { uuid: created.object[0].uuid } }
        const direct = db.execute({ ...request, uuid: 'runtime' })
        const scoped = organization.db.execute({ ...request, uuid: 'scoped' })
        await Promise.all([...gates.values()].map(gate => gate.entered.promise))

        let closed = false
        const closing = db.trees.close(payload.organizationId).then(result => { closed = true; return result })
        assert.equal((await db.execute(request)).success, true)
        assert.equal((await organization.db.execute(request)).success, true)
        gates.get('runtime').release.resolve()
        assert.equal((await direct).success, true)
        assert.equal(closed, false)
        gates.get('scoped').release.resolve()
        assert.deepEqual((await scoped).error, ['scoped read failed'])
        assert.deepEqual(await closing, { success: true })
    } finally {
        for (const gate of gates.values()) gate.release.resolve()
        await db.trees.close()
    }
})

test('eviction removes idle Trees during concurrent CRUD and recreated organizations restore handed-off data', { timeout: 10000 }, async () => {
    const persistence = new MemoryDisk()
    let pendingWrites = 0
    const executePersistence = persistence.execute.bind(persistence)
    persistence.execute = async request => {
        if (request.operation === 'write' || request.operation === 'delete') pendingWrites++
        try { return await executePersistence(request) }
        finally { if (request.operation === 'write' || request.operation === 'delete') pendingWrites-- }
    }
    const flushPersistence = async () => {
        while (pendingWrites) await new Promise(resolve => setImmediate(resolve))
    }
    const db = await DB.init({}, { prompt: false, persistence })
    const runtime = databaseRuntimes.get(db)
    const scope = { ...payload, organizationId: 'eviction-recreate-org' }
    try {
        const first = await db.execute({ ...scope, array: 'first', execute: 'object.create', object: { uuid: 'first-record', value: 1 } })
        const second = await db.execute({ ...scope, array: 'second', execute: 'object.create', object: { uuid: 'second-record', value: 1 } })
        assert.equal(first.success, true)
        assert.equal(second.success, true)
        await waitForIndex(runtime)
        await flushPersistence()

        const partition = runtime.trees.organizations.get(scope.organizationId)
        const activeTree = primaryTree(runtime, { ...scope, array: 'first' })
        const idleTree = primaryTree(runtime, { ...scope, array: 'second' })
        assert.notEqual(activeTree, idleTree)
        const originalExecute = activeTree.execute
        let entered
        let release
        const started = new Promise(resolve => { entered = resolve })
        const blocked = new Promise(resolve => { release = resolve })
        activeTree.execute = async function(request) {
            if (request.uuid === 'hold-eviction') { entered(); await blocked }
            return originalExecute.call(this, request)
        }
        const active = db.execute({ ...scope, array: 'first', execute: 'object.read', uuid: 'hold-eviction', object: { uuid: 'first-record' } })
        await started

        let evictionFinished = false
        const eviction = db.trees.close(scope.organizationId).then(result => { evictionFinished = true; return result })
        assert.equal(partition.trees.has(idleTree.uuid), false, 'idle Trees leave independently while the active Tree drains')
        assert.equal(partition.trees.has(activeTree.uuid), true)

        const duringEviction = await Promise.all([
            db.execute({ ...scope, array: 'second', execute: 'object.update', object: { uuid: 'second-record', value: 2 } }),
            db.execute({ ...scope, array: 'second', execute: 'object.create', object: { uuid: 'created-during-eviction', value: 3 } })
        ])
        assert.ok(duringEviction.every(result => result.success), JSON.stringify(duringEviction.map(result => result.error)))
        assert.equal(evictionFinished, false, 'new CRUD does not cancel an in-progress organization eviction')
        release()
        assert.equal((await active).success, true)
        await flushPersistence()
        assert.deepEqual(await eviction, { success: true })
        assert.equal(runtime.trees.organizations.has(scope.organizationId), false)

        const restored = await Promise.all([
            db.execute({ ...scope, array: 'first', execute: 'object.read', object: { uuid: 'first-record' } }),
            db.execute({ ...scope, array: 'second', execute: 'object.read', filter: { query: {}, limit: 0 } })
        ])
        assert.equal(restored[0].object[0].value, 1)
        assert.deepEqual(restored[1].object.map(object => [object.uuid, object.value]).sort(), [
            ['created-during-eviction', 3], ['second-record', 2]
        ])
        await waitForIndex(runtime)
        await flushPersistence()
    } finally {
        await db.trees.close()
        await db.persistence?.idle()
    }
})

test('Tree reads preserve UUID scope and filtered page counts without Awareness response metadata', async () => {
    const db = await DB.init({}, { prompt: false, persistence: false })
    const runtime = databaseRuntimes.get(db)
    try {
        const created = await db.execute({ ...payload, execute: 'object.create', object: [
            { uuid: 'read-one', group: 'example', rank: 1 },
            { uuid: 'read-two', group: 'example', rank: 2 }
        ] })
        const neighbor = await db.execute({ ...payload, array: 'neighbor', execute: 'object.create',
            object: { uuid: 'read-other-array', group: 'example', rank: 3 } })
        assert.equal(created.success, true)
        assert.equal(neighbor.success, true)
        await waitForIndex(runtime)
        const first = created.object[0]
        const request = { ...payload, execute: 'db.object.read', timeStamp: 'fixed', awareness: ['discard'] }

        const direct = await db.execute(Object.freeze({ ...request, object: Object.freeze({ uuid: first.uuid }) }))
        const batch = await db.execute({ ...request, object: [{ uuid: first.uuid }] })
        assert.deepEqual(direct, batch)
        assert.equal(direct.object[0], first)
        assert.equal(Object.hasOwn(direct, 'awareness'), false)
        const other = await db.execute({ ...request, object: { uuid: neighbor.object[0].uuid } })
        assert.equal(other.success, true)
        assert.deepEqual(other.object, [])

        const tree = primaryTree(runtime, payload)
        const planner = tree.planner
        let calls = 0
        tree.planner = async (...args) => { calls++; return planner(...args) }
        const filter = Object.freeze({ query: { group: 'example' }, limit: 1,
            sort: [{ key: 'rank', direction: 'desc' }] })
        const page = await db.execute(Object.freeze({ ...request, filter }))
        assert.equal(page.success, true)
        assert.deepEqual(page.object.map(row => row.uuid), ['read-two'])
        assert.deepEqual(page.filter, { ...filter, startingIndex: 0, index: 1, count: 2 })
        assert.equal(Object.hasOwn(page, 'awareness'), false)
        assert.equal(calls, 1)
    } finally { await db.trees.close() }
})
