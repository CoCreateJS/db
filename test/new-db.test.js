import { testOrganization } from '../test-support/tree.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { waitForIdle, waitForCondition } from './benchmarks/shared/wait-for-index.mjs'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Disk from '../src/server/persistence/server.js'
import { createRuntime } from '../test-support/runtime.mjs'
import { Tree } from '../src/server/index.js'
import { createConfiguration } from '../src/server/configuration.js'
import { inspectTree } from '../test-support/tree.mjs'
import { leafPath, MemoryDisk } from '../test-support/memory-disk.mjs'

const envelope = { organizationId: 'index-org', storage: 'test', database: 'app', array: 'items' }
const treeFor = async index => inspectTree(await testOrganization(index, envelope.organizationId))
const createDatabase = async (options = {}) => {
    const { server = {}, ...dbOptions } = options
    return await createRuntime(server, { persistence: false, ...dbOptions })
}

test('DB composes Tree, Query Planner, and CRUD and delegates requests', async () => {
    const index = await createDatabase()
    const created = await index.execute({ ...envelope, execute: 'object.create', object: { label: 'from-index' } })

    assert.equal(created.success, true, created.error?.join('; '))
    assert.equal(created.object.length, 1)
    const read = await index.execute({ ...envelope, execute: 'object.read', object: { uuid: created.object[0].uuid } })
    assert.equal(read.success, true, read.error?.join('; '))
    assert.equal(read.object[0].label, 'from-index')
    const tree = inspectTree(await testOrganization(index, envelope.organizationId))
    assert.equal(tree.uuid, envelope.organizationId)
    assert.equal(typeof index.planner, 'function')
    await index.close()
})

test('DB uses supplied config ahead of stored config', async () => {
    const stored = { version: 'stored', roots: { $tenant_id: {}, object: { parent: '$tenant_id' } } }
    const persistence = new MemoryDisk(stored)
    const supplied = { version: 'supplied', roots: { storage: {}, database: { parent: 'storage' }, array: { parent: 'database' }, object: { parent: 'array' } } }
    const index = await createDatabase({ config: supplied, persistence })

    assert.equal(index.config.version, 'supplied')
    assert.ok(index.config.roots.storage)
})

test('DB composes organization Trees from its supplied defaults rather than stored config', async () => {
    const stored = {
        version: 'stored',
        roots: { storage: {}, database: { parent: 'storage' }, array: { parent: 'database' }, object: { parent: 'array' } }
    }
    const persistence = new MemoryDisk(stored)
    persistence.files.set(`${envelope.organizationId}/roots.json`, JSON.stringify(stored.roots))
    const index = await createDatabase({ persistence })

    const organization = await testOrganization(index, envelope.organizationId)
    assert.ok(organization.roots.storage.uuid)
    assert.equal(organization.roots.$tenant_id, undefined, 'default roots take precedence over saved roots')
    await index.close()
})

test('DB composes a custom execution function onto each selected primary Tree', async () => {
    const index = await createDatabase()
    const created = await index.execute({ ...envelope, execute: 'object.create', object: { value: 1 } })
    const organization = await testOrganization(index, envelope.organizationId)
    const tree = await index.trees.get(envelope.organizationId, created.object[0].parent)
    const request = { ...envelope, execute: 'object.read' }
    let received
    tree.execute = async value => { received = value; return { success: true } }
    assert.equal((await index.execute(request)).success, true)
    assert.equal(received.execute, request.execute)
    assert.equal(received.organizationId, request.organizationId)
    assert.equal(typeof received.timeStamp, 'string')
    await index.close()
})

test('DB executes locally regardless of Server process role and unregisters telemetry on close', async () => {
    for (const isPrimary of [false, true]) {
        const server = new EventEmitter()
        Object.assign(server, { isPrimary, isWorker: true,
            send() { throw new Error('DB must not use Server transport') } })
        const db = await createRuntime(server, { persistence: false })
        try {
            assert.deepEqual(server.eventNames(), ['telemetry', "$startsWith('db.')"])
            const response = await db.execute({ ...envelope, execute: 'object.create', object: { value: 'local' } })
            assert.equal(response.success, true)
            const tree = await db.trees.get(envelope.organizationId, response.object[0].parent)
            assert.equal((await tree.leaves.get(response.object[0].uuid)).value, 'local')
        } finally { await db.close() }
        assert.deepEqual(server.eventNames(), [])
    }
})

test('shared package entry dynamically composes server persistence and restores leaves after restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreatedb-entry-'))
    const persistence = await Disk.init({ directory })
    let db
    let restarted
    try {
        db = await createRuntime({ persistence }, { mode: 'adaptive' })
        const created = await db.execute({
            ...envelope,
            execute: 'object.create',
            object: { label: 'survives-entry-restart' }
        })
        assert.equal(created.success, true, created.error?.join('; '))
        const uuid = created.object[0].uuid
        await waitForIdle(db)
        await waitForIdle(db)
        await db.close()
        db = undefined

        restarted = await createRuntime({ persistence }, { mode: 'adaptive' })
        const read = await restarted.execute({
            ...envelope,
            execute: 'object.read',
            object: { uuid }
        })
        assert.equal(read.success, true, read.error?.join('; '))
        assert.equal(read.object[0].label, 'survives-entry-restart')
    } finally {
        await db?.close()
        await restarted?.close()
        await rm(directory, { recursive: true, force: true })
    }
})

test('DB attaches the Disk resource to Tree and Tree can replace it', async () => {
    const persistence = new MemoryDisk()
    const requests = []
    const index = await createDatabase({ persistence, config: { roots: { storage: {}, database: { parent: 'storage' }, array: { parent: 'database' }, object: { parent: 'array' } } } })
    const execute = persistence.execute.bind(persistence)
    persistence.execute = async request => { requests.push(request); return await execute(request) }

    const created = await index.execute({ ...envelope, execute: 'object.create', object: { value: 'persistence-hook' } })
    await waitForIdle(index)
    assert.equal(created.success, true, created.error?.join('; '))
    const primaryTree = await index.trees.get(envelope.organizationId, created.object[0].parent)
    assert.equal(primaryTree.persistence, persistence)
    assert.ok(requests.every(request => typeof request.operation === 'string' && typeof request.kind === 'string'))
    assert.ok(requests.some(request => request.operation === 'write' && request.kind === 'leaf'))
    assert.ok(requests.some(request => request.operation === 'write' && request.kind === 'branch'))
    const leaf = await (await treeFor(index)).getLeaf(created.object[0].uuid)
    await (await treeFor(index)).harvest({ uuid: leaf.parent })
    const read = await index.execute({ ...envelope, execute: 'object.read', object: { uuid: leaf.uuid } })
    assert.equal(read.success, true, read.error?.join('; '))
    assert.equal(read.object[0].value, 'persistence-hook')
    assert.ok(requests.some(request => request.operation === 'read' && request.kind === 'leaf'))

    const resident = await (await treeFor(index)).leaves.get(leaf.uuid)
    await waitForIdle(index)
    await (await treeFor(index)).harvest({ uuid: resident.parent })
    const updated = await index.execute({ ...envelope, execute: 'object.update', object: { uuid: leaf.uuid, value: 'updated-from-persistence' } })
    assert.equal(updated.success, true, updated.error?.join('; '))
    assert.equal(updated.object[0].value, 'updated-from-persistence')
    await waitForIdle(index)

    const updatedResident = await (await treeFor(index)).leaves.get(leaf.uuid)
    await waitForIdle(index)
    await (await treeFor(index)).harvest({ uuid: updatedResident.parent })
    const deleted = await index.execute({ ...envelope, execute: 'object.delete', object: { uuid: leaf.uuid } })
    assert.equal(deleted.success, true, deleted.error?.join('; '))
    await waitForIdle(index)
    assert.equal(persistence.hasLeaf(leaf.uuid), false)

    const replacementRequests = []
    index.persistence = { queue: persistence.queue, async execute(request) { replacementRequests.push(request); return await execute(request) } }
    const replacement = await index.execute({ ...envelope, execute: 'object.create', object: { value: 'replacement-persistence' } })
    assert.equal(replacement.success, true, replacement.error?.join('; '))
    await waitForIdle(index)
    assert.ok(replacementRequests.some(request => request.operation === 'write' && request.kind === 'leaf'))
    assert.ok(replacementRequests.some(request => request.operation === 'write' && request.kind === 'branch'))
})

test('DB without an attached persistence operates in memory', async () => {
    const db = await createRuntime({}, { persistence: false })
    const created = await db.execute({ ...envelope, execute: 'object.create', object: { value: 'memory-only' } })
    assert.equal(created.success, true, created.error?.join('; '))
    assert.deepEqual(Object.keys(db.persistence.queue), [])
    assert.equal(db.mode, 'adaptive')
    assert.deepEqual(db.config.memory, { harvestAt: 75, retainAt: 50, rejectAt: 85, resumeAt: 80 })
    assert.equal((await db.execute({ ...envelope, execute: 'object.read', object: { uuid: created.object[0].uuid } })).success, true)
    await waitForIdle(db)
    await db.close()
})

test('create acknowledges the resident leaf before the queued local persistence write, and hands off all changed files without persistence ordering barriers', async () => {
    const persistence = new MemoryDisk()
    let beginWrite
    let releaseWrite
    const writeStarted = new Promise(resolve => { beginWrite = resolve })
    const blocked = new Promise(resolve => { releaseWrite = resolve })
    const events = []
    const execute = persistence.execute.bind(persistence)
    persistence.execute = async request => {
        if (request.operation === 'write' && request.kind === 'leaf') {
            events.push('leaf-write-start')
            beginWrite()
            await blocked
            events.push('leaf-write-end')
        } else if (request.operation === 'write' && request.kind === 'branch') {
            events.push('branch-write')
        }
        return await execute(request)
    }
    const index = await createDatabase({
        persistence,
        config: { roots: { storage: {}, database: { parent: 'storage' }, array: { parent: 'database' }, object: { parent: 'array' } } }
    })

    const response = await index.execute({ ...envelope, execute: 'object.create', object: { value: 'ack-first' } })
    assert.equal(response.success, true, response.error?.join('; '))
    assert.deepEqual(events, [], 'persistence work starts only after the create response has been returned')
    assert.equal((await (await treeFor(index)).leaves.get(response.object[0].uuid)).value, 'ack-first')
    await writeStarted
    assert.ok(events.includes('leaf-write-start'), 'leaf writes begin after acknowledgement')

    releaseWrite()
    await waitForIdle(index)
    assert.ok(events.includes('leaf-write-end') && events.includes('branch-write'), 'both file kinds complete through the adapter')
    await index.close()
})

test('update and delete acknowledge their map mutation before local persistence work', { timeout: 5000 }, async () => {
    const persistence = new MemoryDisk()
    const index = await createDatabase({
        persistence,
        config: { roots: { storage: {}, database: { parent: 'storage' }, array: { parent: 'database' }, object: { parent: 'array' } } }
    })
    const created = await index.execute({ ...envelope, execute: 'object.create', object: { value: 'before' } })
    assert.equal(created.success, true, created.error?.join('; '))
    const uuid = created.object[0].uuid
    await waitForIdle(index)

    let releaseLeafWrite
    let beginLeafWrite
    const updateEvents = []
    let leafWriteStarted = new Promise(resolve => { beginLeafWrite = resolve })
    let leafWriteBlocked = new Promise(resolve => { releaseLeafWrite = resolve })
    const execute = persistence.execute.bind(persistence)
    persistence.execute = async request => {
        if (request.operation === 'write' && request.kind === 'leaf') {
            updateEvents.push('leaf-write-start')
            beginLeafWrite()
            await leafWriteBlocked
        }
        return await execute(request)
    }

    const updated = await index.execute({ ...envelope, execute: 'object.update', object: { uuid, value: 'after' } })
    assert.equal(updated.success, true, updated.error?.join('; '))
    assert.deepEqual(updateEvents, [], 'persistence work starts only after the update response has been returned')
    assert.equal(updated.object[0].value, 'after')
    assert.equal((await (await treeFor(index)).leaves.get(uuid)).value, 'after')
    await leafWriteStarted
    releaseLeafWrite()
    await waitForIdle(index)
    assert.equal(JSON.parse(persistence.files.get(leafPath(uuid, envelope.organizationId, created.object[0].parent))).object.value, 'after')

    let releaseLeafDelete
    let beginLeafDelete
    let leafDeleteCount = 0
    const leafDeleteStarted = new Promise(resolve => { beginLeafDelete = resolve })
    const leafDeleteBlocked = new Promise(resolve => { releaseLeafDelete = resolve })
    persistence.execute = async request => {
        if (request.operation === 'delete' && request.kind === 'leaf') {
            leafDeleteCount++
            beginLeafDelete()
            await leafDeleteBlocked
        }
        return await execute(request)
    }

    const deleted = await index.execute({ ...envelope, execute: 'object.delete', object: { uuid } })
    assert.equal(deleted.success, true, deleted.error?.join('; '))
    assert.equal(leafDeleteCount, 0, 'persistence deletion starts only after the delete response has been returned')
    assert.equal(deleted.object[0].uuid, uuid)
    assert.equal(await (await treeFor(index)).leaves.get(uuid), undefined)
    await leafDeleteStarted
    releaseLeafDelete()
    await waitForIdle(index)
    assert.equal(persistence.hasLeaf(uuid), false)
    assert.equal(leafDeleteCount, 1, 'automatic index work deletes the leaf file only once')
    await index.close()
})

test('UUID reads hydrate serialized files through the single persistence interface without reindexing', async () => {
    const persistence = new MemoryDisk(), requests = []
    const execute = persistence.execute.bind(persistence)
    persistence.execute = request => { requests.push(request); return execute(request) }
    const index = await createDatabase({ persistence })
    const seed = await index.execute({ ...envelope, execute: 'object.create', object: { value: 'local' } })
    const leaf = { uuid: 'external-leaf', _tree: 'object', value: 'from-persistence', parent: seed.object[0].parent }
    await waitForIdle(index)
    persistence.files.set(leafPath(leaf.uuid, envelope.organizationId, leaf.parent), JSON.stringify({ object: leaf }))
    requests.length = 0
    const first = await index.execute({ ...envelope, execute: 'object.read', object: { uuid: leaf.uuid } })
    assert.equal(first.success, true, first.error?.join('; '))
    assert.equal(first.object[0].value, 'from-persistence')
    const reads = requests.filter(request => request.operation === 'read').length
    const second = await index.execute({ ...envelope, execute: 'object.read', object: { uuid: leaf.uuid } })
    assert.equal(second.object[0], first.object[0])
    assert.equal(requests.filter(request => request.operation === 'read').length, reads)
    assert.equal(index.pendingIndexCount, 0)
    assert.equal(requests.some(request => request.operation === 'write'), false, 'hydration does not echo data back to the same provider')
    await index.close()
})

test('Tree sends serialized changes once to persistence after indexing', async () => {
    const sent = []
    const persistence = new MemoryDisk()
    const execute = persistence.execute.bind(persistence)
    persistence.execute = request => {
        if (request.operation === 'write' || request.operation === 'delete') sent.push(request)
        return execute(request)
    }
    persistence.persist = async () => ({ success: true, count: sent.length })
    const index = await createDatabase({ persistence })
    const created = await index.execute({ ...envelope, execute: 'object.create', object: { value: 'persist-me' } })
    const leaf = created.object[0]

    assert.equal(created.success, true, created.error?.join('; '))
    assert.equal((await index.trees.get(envelope.organizationId, leaf.parent)).persistence, persistence)
    const leafOperations = () => sent.filter(operation => operation.uuid === leaf.uuid)
    assert.equal(leafOperations().length, 0, 'Persistence is notified only after indexing')
    await waitForIdle(index)
    assert.equal(leafOperations().length, 1)
    assert.equal(leafOperations()[0].operation, 'write')
    assert.equal(leafOperations()[0].kind, 'leaf')
    assert.equal(leafOperations()[0].organizationId, envelope.organizationId)
    assert.equal(JSON.parse(leafOperations()[0].data).object.value, 'persist-me', 'Persistence receives serialized file data')
    const branchOperations = () => sent.filter(operation => operation.kind === 'branch')
    assert.ok(branchOperations().some(operation => operation.operation === 'write' && typeof operation.data === 'string'),
        'the indexer notifies Persistence about changed branch IDs after writing their local files')
    assert.ok(branchOperations().every(operation => typeof operation.data === 'string'))
    const notificationsBeforeHarvest = sent.length
    const harvested = await (await treeFor(index)).harvest({ limit: 1 })
    assert.equal(harvested.count, 1)
    assert.equal(sent.length, notificationsBeforeHarvest, 'harvesting does not resend already persisted branch records')

    await index.execute({ ...envelope, execute: 'object.update', object: { uuid: leaf.uuid, value: 'updated' } })
    assert.equal(leafOperations().length, 1, 'Persistence is not notified before the update is indexed')
    await waitForIdle(index)
    assert.equal(leafOperations().length, 2)
    assert.equal(leafOperations()[1].operation, 'write')
    assert.equal(JSON.parse(leafOperations()[1].data).object.value, 'updated')

    const flushed = await (await (await testOrganization(index, envelope.organizationId)).getTree(leaf.parent)).persist()
    assert.equal(flushed.success, true)
    assert.equal(flushed.count, sent.length)

    await index.execute({ ...envelope, execute: 'object.delete', object: { uuid: leaf.uuid } })
    assert.equal(leafOperations().length, 2, 'Persistence is not notified before the deletion is indexed')
    await waitForIdle(index)
    assert.equal(leafOperations().length, 3)
    assert.equal(leafOperations()[2].operation, 'delete')
    assert.equal(leafOperations()[2].kind, 'leaf')
    await index.close()
})

test('Tree emits no Persistence operations when no resource is attached', async () => {
    const index = await createDatabase()
    const created = await index.execute({ ...envelope, execute: 'object.create', object: { value: 'local-only' } })
    assert.equal(created.success, true, created.error?.join('; '))
    const organization = await treeFor(index)
    const primary = await index.trees.get(envelope.organizationId, created.object[0].parent)
    const request = { operation: 'write', kind: 'leaf', primary: primary.uuid, uuid: 'unattached' }
    assert.equal(await primary.persistence.execute(request), request)
    assert.equal(await primary.persistence.execute({ operation: 'read', kind: 'leaf', primary: primary.uuid, uuid: 'missing' }), undefined)
    assert.equal(await primary.persistence.execute({ operation: 'has', kind: 'file', path: 'missing' }), false)
    assert.deepEqual(await primary.persistence.execute({ operation: 'list', kind: 'directory' }), [])
    assert.throws(() => primary.setDiskFirst(true), /requires persistence/)
    assert.equal(primary.persistence, index.persistence)
    assert.deepEqual(await primary.persist(), { success: false, skipped: true })
    await index.close()
})

test('disk-first requests acknowledge the live leaf and release it after queued index work', async () => {
    const persistence = new MemoryDisk()
    const leafReads = []
    const execute = persistence.execute.bind(persistence)
    persistence.execute = async request => {
        if (request.operation === 'read' && request.kind === 'leaf') leafReads.push(request.uuid)
        return await execute(request)
    }
    const index = await createDatabase({
        persistence,
        config: { roots: { storage: {}, database: { parent: 'storage' }, array: { parent: 'database' }, object: { parent: 'array' } } },
    })
    const tree = await treeFor(index)
    index.setDiskFirst(true)
    const response = await index.execute({ ...envelope, execute: 'object.create', object: { value: 'disk-first' } })

    assert.equal(response.success, true, response.error?.join('; '))
    assert.equal(typeof response.object[0].getFile, 'function', 'response returns the live Tree leaf')
    await waitForIdle(index)
    assert.equal(persistence.hasLeaf(response.object[0].uuid), true)
    assert.deepEqual(leafReads, [], 'index completion releases the in-memory leaf without rereading it')
    const hydrated = await index.execute({ ...envelope, execute: 'object.read', object: { uuid: response.object[0].uuid } })
    assert.equal(hydrated.object[0].value, 'disk-first')
    assert.equal(leafReads.at(-1), response.object[0].uuid, 'the requested leaf is hydrated from persistence')
    assert.equal(leafReads.length, 4, 'the three scoped ancestor records and requested leaf are resolved cold')
})
