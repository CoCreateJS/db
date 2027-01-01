import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTestTree } from '../test-support/tree.mjs'
import { init, persistencePath } from '../src/server/persistence/index.js'
import { waitForIndex } from './benchmarks/shared/wait-for-index.mjs'

const scope = { organizationId: 'binary-delete-org', storage: 'test', database: 'app', array: 'items' }
const seeds = { storage: scope.storage, database: scope.database, array: scope.array }
const binary = uuid => ({ operation: 'read', kind: 'binary', organizationId: scope.organizationId, seeds, uuid })
const leaf = uuid => ({ operation: 'read', kind: 'leaf', organizationId: scope.organizationId, seeds, uuid })

async function fixture(t) {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-binary-delete-'))
    const base = await init({ directory, onError: error => { throw error } })
    const events = []
    const persistence = {
        execute(request) { events.push({ ...request }); return base.execute(request) },
        idle: () => base.idle()
    }
    const tree = await createTestTree({ persistence })
    t.after(async () => {
        await tree.close()
        await base.idle().catch(() => {})
        await rm(directory, { recursive: true, force: true })
    })
    return { directory, base, events, persistence, tree }
}

async function fileExists(directory, request) {
    try { await stat(join(directory, persistencePath(request))); return true }
    catch (error) { if (error.code === 'ENOENT') return false; throw error }
}

test('ordinary, batch, and filtered Leaf deletion removes only uniquely owned resources', async t => {
    const { directory, base, events, tree } = await fixture(t)
    const created = await tree.execute({ ...scope, execute: 'object.create', object: [
        { uuid: 'remove-a', group: 'remove', values: [{ src: { $binary: 0 }, preview: { $binary: 0 } }, { src: { $binary: 1 } }],
            $binary: [Uint8Array.from([1, 2, 3]), new Uint8Array()] },
        { uuid: 'remove-b', group: 'remove', src: { $binary: 0 }, $binary: [Uint8Array.from([4, 5])] },
        { uuid: 'keep', group: 'keep', src: { $binary: 0 }, $binary: [Uint8Array.from([6, 7])] },
        { uuid: 'ordinary', group: 'ordinary', label: 'no binaries' }
    ] })
    assert.equal(created.success, true, created.error?.join('; '))
    const owned = new Map()
    const binaryAddresses = new Map(events.filter(request => request.kind === 'binary' && request.operation === 'write')
        .map(request => [request.uuid, request]))
    const addressFor = uuid => binaryAddresses.get(uuid)
    for (const uuid of ['remove-a', 'remove-b', 'keep']) {
        const resident = await tree.leaves.get(uuid)
        owned.set(uuid, [...new Set([resident.values?.[0]?.src?.$binary, resident.values?.[0]?.preview?.$binary,
            resident.values?.[1]?.src?.$binary, resident.src?.$binary].filter(Boolean))])
    }
    assert.equal(owned.get('remove-a').length, 2, 'repeated references share one resource UUID')
    assert.equal(owned.get('remove-b').length, 1)
    assert.equal(owned.get('keep').length, 1)
    await waitForIndex(tree)
    await base.idle()
    for (const ids of owned.values()) for (const id of ids)
        assert.equal(await fileExists(directory, addressFor(id)), true)
    const otherArrayBinary = { ...addressFor(owned.get('keep')[0]), seeds: { ...addressFor(owned.get('keep')[0]).seeds, array: 'other-items' } }
    await base.execute({ ...otherArrayBinary, operation: 'write', data: Uint8Array.from([99]) })
    const unownedBinary = { ...addressFor(owned.get('keep')[0]), operation: 'write', uuid: 'caller-supplied-cleanup',
        data: Uint8Array.from([98]) }
    await base.execute(unownedBinary)
    await base.idle()

    events.length = 0
    const ordinaryDelete = await tree.execute({ ...scope, execute: 'object.delete', object: { uuid: 'ordinary' } })
    assert.equal(ordinaryDelete.success, true)
    await waitForIndex(tree)
    await base.idle()
    assert.equal(events.some(request => request.operation === 'read'), false, 'ordinary deletion performs no persistence reads')
    assert.equal(events.some(request => request.operation === 'delete' && request.kind === 'leaf' && request.binaryDeletes?.length), false)

    const filteredDelete = await tree.execute({ ...scope, execute: 'object.delete', filter: { query: { group: 'remove' } } })
    assert.equal(filteredDelete.success, true)
    assert.equal(filteredDelete.object.length, 2)
    await waitForIndex(tree)
    await base.idle()
    for (const uuid of ['remove-a', 'remove-b']) for (const id of owned.get(uuid))
        assert.equal(await fileExists(directory, addressFor(id)), false,
            `${uuid} resource ${id} was removed; cleanup=${JSON.stringify(events.filter(request => request.operation === 'delete' && request.kind === 'leaf').map(({ uuid, binaryDeletes, organizationId, seeds, path }) => ({ uuid, binaryDeletes, organizationId, seeds, path })))}`)
    for (const id of owned.get('keep')) assert.equal(await fileExists(directory, addressFor(id)), true)
    assert.equal(await fileExists(directory, otherArrayBinary), true, 'array scope comes from the deleted Leaf')
    const deleteRecords = events.filter(request => request.operation === 'delete' && request.kind === 'leaf' && request.binaryDeletes)
    assert.equal(deleteRecords.length, 2)
    assert.deepEqual(new Set(deleteRecords.flatMap(request => request.binaryDeletes)),
        new Set([...owned.get('remove-a'), ...owned.get('remove-b')]))

    await tree.execute({ ...scope, execute: 'object.delete', object: { uuid: 'keep' }, binaryDeletes: [unownedBinary.uuid] })
    await waitForIndex(tree)
    await base.idle()
    assert.equal(await fileExists(directory, otherArrayBinary), true, 'application cleanup metadata is ignored')
    assert.equal(await fileExists(directory, unownedBinary), true, 'unowned same-array resource is untouched')
    assert.equal(events.some(request => request.operation === 'read' && request.kind === 'binary'), false,
        'cleanup never reads binary payloads')
})

test('pending Leaf create and delete coalescing retains binary cleanup metadata', async t => {
    const { directory, base, events, tree } = await fixture(t)
    const created = await tree.execute({ ...scope, execute: 'object.create', object: {
        uuid: 'pending-delete', src: { $binary: 0 }, $binary: [Uint8Array.from([8, 9, 10])]
    } })
    assert.equal(created.success, true, created.error?.join('; '))
    const resident = await tree.leaves.get('pending-delete')
    const binaryId = resident.src.$binary
    const removed = await tree.execute({ ...scope, execute: 'object.delete', object: { uuid: 'pending-delete' } })
    assert.equal(removed.success, true)
    await waitForIndex(tree)
    await base.idle()
    const resource = events.find(request => request.kind === 'binary' && request.operation === 'write' && request.uuid === binaryId)
    assert.equal(await fileExists(directory, resource), false)
    const deletes = events.filter(request => request.operation === 'delete' && request.kind === 'leaf' && request.uuid === 'pending-delete')
    assert.ok(deletes.some(request => request.binaryDeletes?.includes(binaryId)))
    assert.deepEqual(events.filter(request => request.kind === 'leaf' && request.uuid === 'pending-delete')
        .map(request => request.operation), ['delete'])
})

test('Leaf updates retire only references absent from the final object', async t => {
    const { directory, base, events, tree } = await fixture(t)
    const created = await tree.execute({ ...scope, execute: 'object.create', object: {
        uuid: 'update-retirement', label: 'before', src: { $binary: 0 }, nested: { copy: { $binary: 0 } },
        copies: [{ src: { $binary: 0 } }], retired: { $binary: 1 },
        $binary: [Uint8Array.from([1, 2, 3]), Uint8Array.from([4, 5, 6])]
    } })
    assert.equal(created.success, true, created.error?.join('; '))
    const resident = await tree.leaves.get('update-retirement')
    const retainedId = resident.src.$binary
    const retiredId = resident.retired.$binary
    const binaryWrites = new Map(events.filter(request => request.kind === 'binary' && request.operation === 'write')
        .map(request => [request.uuid, request]))
    await waitForIndex(tree)
    await base.idle()

    events.length = 0
    const partial = await tree.execute({ ...scope, execute: 'object.update', object: {
        uuid: 'update-retirement', $update: { $unset: { retired: true, src: true } }
    } })
    assert.equal(partial.success, true, partial.error?.join('; '))
    await waitForIndex(tree)
    await base.idle()
    assert.equal(await fileExists(directory, binaryWrites.get(retiredId)), false)
    assert.equal(await fileExists(directory, binaryWrites.get(retainedId)), true,
        'nested and array references retain a resource after other references are removed')
    assert.equal(events.filter(request => request.kind === 'binary' && request.operation === 'read').length, 1,
        'the surviving resource is read only for the ordinary full-object response')

    events.length = 0
    const replacement = await tree.execute({ ...scope, execute: 'object.update', object: {
        uuid: 'update-retirement', nested: { copy: { $binary: 0 } }, $binary: [Uint8Array.from([7, 8, 9])]
    } })
    assert.equal(replacement.success, true, replacement.error?.join('; '))
    await waitForIndex(tree)
    await base.idle()
    const replacementId = (await tree.leaves.get('update-retirement')).nested.copy.$binary
    assert.notEqual(replacementId, retainedId)
    assert.equal(await fileExists(directory, binaryWrites.get(retainedId)), true,
        'replacement does not retire a resource still referenced by the array')
    const replacementWrite = events.find(request => request.kind === 'binary' && request.operation === 'write' && request.uuid === replacementId)
    assert.ok(replacementWrite)
    assert.equal(await fileExists(directory, replacementWrite), true)

    events.length = 0
    const metadata = await tree.execute({ ...scope, execute: 'object.update', upsert: true, object: {
        uuid: 'update-retirement', label: 'metadata only'
    } })
    assert.equal(metadata.success, true, metadata.error?.join('; '))
    await waitForIndex(tree)
    await base.idle()
    assert.equal(await fileExists(directory, binaryWrites.get(retainedId)), true)
    assert.equal(await fileExists(directory, replacementWrite), true)
    assert.equal(events.filter(request => request.kind === 'binary' && request.operation === 'read').length, 2,
        'metadata update hydration is the only binary read')

    events.length = 0
    const final = await tree.execute({ ...scope, execute: 'object.update', object: {
        uuid: 'update-retirement', $update: { $unset: { nested: true, copies: true } }
    } })
    assert.equal(final.success, true, final.error?.join('; '))
    await waitForIndex(tree)
    await base.idle()
    assert.equal(await fileExists(directory, binaryWrites.get(retainedId)), false,
        'cleanup follows the last nested or array reference')
    assert.equal(await fileExists(directory, replacementWrite), false,
        'replacement resource is cleaned after its final reference is removed')
    assert.equal(events.filter(request => request.kind === 'binary' && request.operation === 'read').length, 0,
        'retirement itself does not read binary payloads')
})

test('scalar updates targeting a binary marker preserve repeated references until the final removal', async t => {
    const { directory, base, events, tree } = await fixture(t)
    const created = await tree.execute({ ...scope, execute: 'object.create', object: {
        uuid: 'binary-marker-target', src: { $binary: 0 }, retained: { src: { $binary: 0 } },
        $binary: [Uint8Array.from([21, 22, 23])]
    } })
    assert.equal(created.success, true, created.error?.join('; '))
    const resourceId = (await tree.leaves.get('binary-marker-target')).src.$binary
    const address = events.find(request => request.kind === 'binary' && request.operation === 'write' && request.uuid === resourceId)
    assert.ok(address)
    await waitForIndex(tree)
    await base.idle()
    assert.equal(await fileExists(directory, address), true)

    const marker = await tree.execute({ ...scope, execute: 'object.update', object: {
        uuid: 'binary-marker-target', '$unset.src.$binary': true
    } })
    assert.equal(marker.success, true, marker.error?.join('; '))
    await waitForIndex(tree)
    await base.idle()
    assert.equal(await fileExists(directory, address), true,
        'the containing marker update retains a resource referenced by another property')

    const containing = await tree.execute({ ...scope, execute: 'object.update', object: {
        uuid: 'binary-marker-target', '$unset.retained.src': true
    } })
    assert.equal(containing.success, true, containing.error?.join('; '))
    await waitForIndex(tree)
    await base.idle()
    assert.equal(await fileExists(directory, address), false,
        'removing the containing property retires the final reference')
})

test('multi-object filtered update retirement removes only the selected Leaves resources', async t => {
    const { directory, base, events, tree } = await fixture(t)
    const created = await tree.execute({ ...scope, execute: 'object.create', object: [
        { uuid: 'filtered-retire-a', group: 'selected', src: { $binary: 0 }, $binary: [Uint8Array.from([10])] },
        { uuid: 'filtered-retire-b', group: 'selected', src: { $binary: 0 }, $binary: [Uint8Array.from([11])] },
        { uuid: 'filtered-retain', group: 'outside', src: { $binary: 0 }, $binary: [Uint8Array.from([12])] }
    ] })
    assert.equal(created.success, true, created.error?.join('; '))
    await waitForIndex(tree)
    await base.idle()
    const writes = new Map(events.filter(request => request.kind === 'binary' && request.operation === 'write')
        .map(request => [request.uuid, request]))
    const ids = ['filtered-retire-a', 'filtered-retire-b', 'filtered-retain'].map(uuid => tree.leaves.get(uuid))
    const leaves = await Promise.all(ids)
    const binaryIds = leaves.map(leaf => leaf.src.$binary)
    const updateResult = await tree.execute({ ...scope, execute: 'object.update', object: [
        { uuid: 'filtered-retire-a' }, { uuid: 'filtered-retire-b' }
    ],
        $update: { $unset: { src: true } }, filter: { query: { group: 'selected' }, limit: 0 } })
    assert.equal(updateResult.success, true, updateResult.error?.join('; '))
    assert.equal(updateResult.object.length, 2)
    await waitForIndex(tree)
    await base.idle()
    for (const id of binaryIds.slice(0, 2)) assert.equal(await fileExists(directory, writes.get(id)), false)
    assert.equal(await fileExists(directory, writes.get(binaryIds[2])), true)
})

test('an update followed by Leaf deletion preserves cleanup through pending changes', async t => {
    const { directory, base, tree } = await fixture(t)
    const created = await tree.execute({ ...scope, execute: 'object.create', object: {
        uuid: 'update-delete-coalesce', src: { $binary: 0 }, $binary: [Uint8Array.from([42, 43])]
    } })
    assert.equal(created.success, true, created.error?.join('; '))
    const id = (await tree.leaves.get('update-delete-coalesce')).src.$binary
    await waitForIndex(tree)
    await base.idle()
    const updated = await tree.execute({ ...scope, execute: 'object.update', object: {
        uuid: 'update-delete-coalesce', $update: { $unset: { src: true } }
    } })
    assert.equal(updated.success, true, updated.error?.join('; '))
    const deleted = await tree.execute({ ...scope, execute: 'object.delete', object: { uuid: 'update-delete-coalesce' } })
    assert.equal(deleted.success, true, deleted.error?.join('; '))
    await waitForIndex(tree)
    await base.idle()
    assert.equal(await fileExists(directory, binary(id)), false)
})

test('retained binary bytes remain exact after update cleanup and cold restart', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-binary-update-restart-'))
    t.after(async () => { await rm(directory, { recursive: true, force: true }) })
    let persistence = await init({ directory, onError: error => { throw error } })
    let tree = await createTestTree({ persistence })
    const created = await tree.execute({ ...scope, execute: 'object.create', object: {
        uuid: 'update-restart-retained', src: { $binary: 0 }, retired: { $binary: 1 },
        $binary: [Uint8Array.from([0, 17, 34, 255]), Uint8Array.from([9, 8])]
    } })
    assert.equal(created.success, true, created.error?.join('; '))
    const resident = await tree.leaves.get('update-restart-retained')
    const retainedId = resident.src.$binary
    const retiredId = resident.retired.$binary
    await waitForIndex(tree)
    await persistence.idle()
    const updateResult = await tree.execute({ ...scope, execute: 'object.update', object: {
        uuid: 'update-restart-retained', $update: { $unset: { retired: true } }
    } })
    assert.equal(updateResult.success, true, updateResult.error?.join('; '))
    await waitForIndex(tree)
    await persistence.idle()
    await tree.close()

    const ownedBinary = uuid => ({ ...binary(uuid), organizationId: 'standalone' })
    assert.equal(await fileExists(directory, ownedBinary(retiredId)), false)
    persistence = await init({ directory, onError: error => { throw error } })
    tree = await createTestTree({ persistence })
    t.after(async () => { await tree.close(); await persistence.idle().catch(() => {}) })
    const recovered = await tree.execute({ ...scope, execute: 'object.read', object: { uuid: 'update-restart-retained' } })
    assert.equal(recovered.success, true, recovered.error?.join('; '))
    assert.deepEqual([...recovered.object[0].$binary[recovered.object[0].src.$binary]], [0, 17, 34, 255])
    assert.equal((await tree.leaves.get('update-restart-retained')).src.$binary, retainedId)
    assert.equal(await fileExists(directory, ownedBinary(retainedId)), true)
})

test('memory eviction does not physically delete owned binary resources', async t => {
    const { directory, base, events, tree } = await fixture(t)
    const created = await tree.execute({ ...scope, execute: 'object.create', object: {
        uuid: 'evicted-leaf', src: { $binary: 0 }, $binary: [Uint8Array.from([11, 12])]
    } })
    assert.equal(created.success, true)
    const id = (await tree.leaves.get('evicted-leaf')).src.$binary
    await waitForIndex(tree)
    await base.idle()
    const resource = events.find(request => request.kind === 'binary' && request.operation === 'write' && request.uuid === id)
    await tree.close()
    assert.equal(await fileExists(directory, resource), true)
})

test('failed Leaf unlink retains binaries and recovery finishes cleanup', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-binary-delete-leaf-failure-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    let persistence = await init({ directory, onError() {} })
    const id = 'leaf-failure-binary'
    await persistence.execute({ ...binary(id), operation: 'write', data: Uint8Array.from([1]) })
    await persistence.idle()
    const target = join(directory, persistencePath(leaf('blocked-leaf')))
    await mkdir(target, { recursive: true })
    assert.equal((await persistence.execute({ ...leaf('blocked-leaf'), operation: 'delete', binaryDeletes: [id] })).accepted, true)
    await assert.rejects(persistence.idle())
    assert.equal(await fileExists(directory, binary(id)), true)
    await rm(target, { recursive: true, force: true })

    persistence = await init({ directory, onError: error => { throw error } })
    assert.equal(await fileExists(directory, binary(id)), false)
    await persistence.idle()
})

test('partial binary cleanup failure retains the oplog and replay is idempotent', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-binary-delete-partial-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    let persistence = await init({ directory, onError() {} })
    const ids = ['partial-first', 'partial-second']
    for (const id of ids) await persistence.execute({ ...binary(id), operation: 'write', data: Uint8Array.from([2]) })
    await persistence.execute({ ...leaf('partial-leaf'), operation: 'write', data: '{"object":{"uuid":"partial-leaf"}}' })
    await persistence.idle()
    const second = join(directory, persistencePath(binary(ids[1])))
    const preserved = `${second}.preserved`
    await rename(second, preserved)
    await mkdir(second, { recursive: true })
    assert.equal((await persistence.execute({ ...leaf('partial-leaf'), operation: 'delete', binaryDeletes: ids })).accepted, true)
    await assert.rejects(persistence.idle())
    assert.equal(await fileExists(directory, leaf('partial-leaf')), false, 'Leaf unlink completed before binary cleanup failed')
    assert.equal(await fileExists(directory, binary(ids[0])), false, 'first binary unlink completed')
    assert.equal(await fileExists(directory, binary(ids[1])), true, 'the failing second resource remains')
    await rm(second, { recursive: true, force: true })
    await rename(preserved, second)

    persistence = await init({ directory, onError: error => { throw error } })
    assert.equal(await fileExists(directory, binary(ids[0])), false)
    assert.equal(await fileExists(directory, binary(ids[1])), false)
    await persistence.idle()
})

test('failed Leaf write keeps retired resources and recovery finishes cleanup', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-binary-update-write-failure-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    let persistence = await init({ directory, onError() {} })
    const id = 'update-write-failure-binary'
    await persistence.execute({ ...binary(id), operation: 'write', data: Uint8Array.from([21, 22]) })
    await persistence.execute({ ...leaf('update-write-failure'), operation: 'write',
        data: JSON.stringify({ object: { uuid: 'update-write-failure', src: { $binary: id } } }) })
    await persistence.idle()
    const target = join(directory, persistencePath(leaf('update-write-failure')))
    const preserved = `${target}.preserved`
    await rename(target, preserved)
    await mkdir(target, { recursive: true })
    assert.equal((await persistence.execute({ ...leaf('update-write-failure'), operation: 'write',
        data: JSON.stringify({ object: { uuid: 'update-write-failure' } }), binaryDeletes: [id] })).accepted, true)
    await assert.rejects(persistence.idle())
    assert.equal(await fileExists(directory, binary(id)), true, 'failed Leaf write retains the retired resource')
    await rm(target, { recursive: true, force: true })
    await rename(preserved, target)

    persistence = await init({ directory, onError: error => { throw error } })
    assert.equal(await fileExists(directory, binary(id)), false)
    assert.deepEqual(JSON.parse(await readFile(target, 'utf8')).object, { uuid: 'update-write-failure' })
    await persistence.idle()
})

test('partial update cleanup failure replays after the Leaf write', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-binary-update-partial-cleanup-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    let persistence = await init({ directory, onError() {} })
    const ids = ['update-cleanup-first', 'update-cleanup-second']
    for (const id of ids) await persistence.execute({ ...binary(id), operation: 'write', data: Uint8Array.from([31]) })
    await persistence.idle()
    const target = join(directory, persistencePath(binary(ids[1])))
    const preserved = `${target}.preserved`
    await rename(target, preserved)
    await mkdir(target, { recursive: true })
    const leafWrite = { ...leaf('update-partial-cleanup'), operation: 'write',
        data: JSON.stringify({ object: { uuid: 'update-partial-cleanup' } }), binaryDeletes: ids }
    assert.equal((await persistence.execute(leafWrite)).accepted, true)
    await assert.rejects(persistence.idle())
    assert.equal(await fileExists(directory, leaf('update-partial-cleanup')), true,
        'Leaf write completes before cleanup failure')
    assert.equal(await fileExists(directory, binary(ids[0])), false)
    assert.equal(await fileExists(directory, binary(ids[1])), true)
    await rm(target, { recursive: true, force: true })
    await rename(preserved, target)

    persistence = await init({ directory, onError: error => { throw error } })
    assert.equal(await fileExists(directory, binary(ids[0])), false)
    assert.equal(await fileExists(directory, binary(ids[1])), false)
    await persistence.idle()
})

test('local cleanup metadata is not forwarded to external persistence destinations', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-binary-delete-external-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const forwarded = []
    const target = { async execute(request) { forwarded.push(request); return { accepted: true } } }
    const persistence = await init({ directory, getStorages: async request => request.kind === 'leaf' ? [target] : [], onError: error => { throw error } })
    const id = 'local-only-cleanup'
    await persistence.execute({ ...binary(id), operation: 'write', data: Uint8Array.from([3, 2, 1]) })
    const resource = { ...leaf('external-leaf'), operation: 'write', data: '{"object":{"uuid":"external-leaf"}}' }
    await persistence.execute(resource)
    await persistence.idle()
    forwarded.length = 0
    const retiredOnWrite = 'external-write-cleanup'
    await persistence.execute({ ...binary(retiredOnWrite), operation: 'write', data: Uint8Array.from([7]) })
    await persistence.idle()
    forwarded.length = 0
    await persistence.execute({ ...leaf('external-leaf'), operation: 'write',
        data: '{"object":{"uuid":"external-leaf","updated":true}}', binaryDeletes: [retiredOnWrite] })
    await persistence.idle()
    const write = forwarded.find(request => request.operation === 'write' && request.kind === 'leaf')
    assert.ok(write)
    assert.equal(Object.hasOwn(write, 'binaryDeletes'), false)
    assert.equal(await fileExists(directory, binary(retiredOnWrite)), false)

    const retiredOnDelete = 'external-delete-cleanup'
    await persistence.execute({ ...binary(retiredOnDelete), operation: 'write', data: Uint8Array.from([8]) })
    await persistence.idle()
    forwarded.length = 0
    await persistence.execute({ ...leaf('external-leaf'), operation: 'delete', binaryDeletes: [retiredOnDelete] })
    await persistence.idle()
    const deletion = forwarded.find(request => request.operation === 'delete')
    assert.ok(deletion)
    assert.equal(Object.hasOwn(deletion, 'binaryDeletes'), false)
    assert.equal(await fileExists(directory, binary(retiredOnDelete)), false)
})
