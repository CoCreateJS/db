import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTestTree } from '../test-support/tree.mjs'
import { MemoryDisk } from '../test-support/memory-disk.mjs'
import { init, persistencePath } from '../src/server/persistence/index.js'
import { waitForIndex } from './benchmarks/shared/wait-for-index.mjs'
import { decodeSegments, encodeSegments } from '@cocreate/coson'

const scope = { organizationId: 'standalone', storage: 'test', database: 'app', array: 'binary-create' }
const address = uuid => ({ operation: 'read', kind: 'binary', organizationId: scope.organizationId,
    seeds: { storage: scope.storage, database: scope.database, array: scope.array }, uuid })
const bytes = value => Buffer.from(value.buffer, value.byteOffset, value.byteLength)

function observe(base, intercept = () => undefined) {
    const events = []
    return {
        events,
        async execute(request) {
            const intercepted = await intercept(request, events)
            if (intercepted?.handled) return intercepted.value
            if (request.kind === 'binary' && request.operation === 'write')
                events.push({ kind: 'binary', uuid: request.uuid, data: request.data })
            if (request.kind === 'binary' && request.operation === 'read') events.push({ kind: 'binary-read' })
            if (request.kind === 'leaf' && request.operation === 'write')
                events.push({ kind: 'leaf', uuid: request.uuid })
            return base.execute(request)
        },
        idle: () => base.idle()
    }
}

test('ordinary create does not call binary persistence', async () => {
    const disk = new MemoryDisk()
    const persistence = observe(disk)
    const tree = await createTestTree({ persistence })
    try {
        const result = await tree.execute({ ...scope, execute: 'object.create', object: { uuid: 'ordinary-fast-path', label: 'plain' } })
        assert.equal(result.success, true, result.error?.join('; '))
        assert.equal(result.object[0], await tree.leaves.get('ordinary-fast-path'))
        await waitForIndex(tree)
        await persistence.idle()
        assert.equal(persistence.events.some(event => event.kind === 'binary'), false)
        assert.ok(persistence.events.some(event => event.kind === 'leaf' && event.uuid === 'ordinary-fast-path'))
    } finally { await tree.close(); await persistence.idle() }
})

test('binary create accepts exact views before Leaf publication and persists raw managed resources', async () => {
    const disk = new MemoryDisk()
    const persistence = observe(disk)
    const tree = await createTestTree({ persistence })
    try {
        const backing = new Uint8Array([99, 1, 2, 3, 4, 88])
        const view = backing.subarray(1, 5)
        const empty = new Uint8Array(0)
        const input = { uuid: 'binary-create-leaf', label: 'indexed sibling', profile: { name: 'Ada' },
            files: [{ preview: { $binary: 0 }, source: { $binary: 1 } }, { src: { $binary: 0 } }],
            $binary: [view, empty] }
        const result = await tree.execute({ ...scope, execute: 'object.create', object: input })
        assert.equal(result.success, true, result.error?.join('; '))
        assert.equal(Object.hasOwn(input, '$binary'), false)
        const [firstId, secondId] = [input.files[0].preview.$binary, input.files[0].source.$binary]
        assert.equal(input.files[1].src.$binary, firstId)
        assert.notEqual(firstId, secondId)
        assert.equal(result.object[0].files[0].preview.$binary, 0)
        assert.equal(result.object[0].files[0].source.$binary, 1)
        assert.equal(result.object[0].files[1].src.$binary, 0)
        assert.equal(result.object[0].$binary[0], view)
        assert.equal(result.object[0].$binary[1], empty)
        assert.equal(Object.hasOwn(input, '$binary'), false)
        assert.equal(input.files[0].preview.$binary, firstId)
        assert.equal(Object.getPrototypeOf(result.object[0]), Object.prototype)
        assert.equal(result.object[0].label, 'indexed sibling')
        assert.deepEqual(result.object[0].profile, { name: 'Ada' })
        const resident = await tree.leaves.get(input.uuid)
        assert.equal(resident.files[0].preview.$binary, firstId)
        assert.ok(Object.getOwnPropertySymbols(resident).length)
        assert.equal(Object.getOwnPropertySymbols(result.object[0]).length, 0)
        const responsePayload = { ...result, execute: 'db.object.create' }
        const roundTrip = decodeSegments(encodeSegments(responsePayload, { operators: false }), { operators: false })
        assert.deepEqual(roundTrip.object[0].files.map(file => Object.keys(file)), result.object[0].files.map(file => Object.keys(file)))
        assert.deepEqual(roundTrip.object[0].files.map(file => [file.preview?.$binary, file.source?.$binary, file.src?.$binary]),
            [[0, 1, undefined], [undefined, undefined, 0]])
        assert.deepEqual([...roundTrip.object[0].$binary[0]], [1, 2, 3, 4])
        assert.deepEqual([...roundTrip.object[0].$binary[1]], [])
        assert.deepEqual(persistence.events.slice(0, 2).map(event => event.kind), ['binary', 'binary'])
        assert.deepEqual(persistence.events.slice(0, 2).map(event => event.data), [view, empty])
        assert.equal(persistence.events.filter(event => event.kind === 'binary').length, 2)
        assert.equal(persistence.events.some(event => event.kind === 'binary-read'), false)

        await waitForIndex(tree)
        await persistence.idle()
        assert.ok(persistence.events.findIndex(event => event.kind === 'leaf' && event.uuid === input.uuid) >= 2)
        const stored = JSON.parse(disk.readLeaf(input.uuid)).object
        assert.equal(stored.files[0].preview.$binary, firstId)
        assert.equal(stored.files[0].source.$binary, secondId)
        assert.equal(Object.hasOwn(stored, '$binary'), false)
        assert.equal(JSON.stringify(stored).includes('99,1,2,3,4,88'), false)
        assert.deepEqual(bytes(disk.files.get(persistencePath(address(firstId)))), bytes(view))
        assert.deepEqual(bytes(disk.files.get(persistencePath(address(secondId)))), bytes(empty))
        const found = await tree.execute({ ...scope, execute: 'object.read', filter: { query: { 'profile.name': 'Ada' }, limit: 0 } })
        assert.deepEqual(found.object.map(value => value.uuid), [input.uuid])
    } finally { await tree.close(); await persistence.idle() }
})

test('batch resource ownership is independent and invalid batches write no binary resources', async () => {
    const disk = new MemoryDisk()
    const persistence = observe(disk)
    const tree = await createTestTree({ persistence })
    try {
        const result = await tree.execute({ ...scope, execute: 'object.create', object: [
            { uuid: 'binary-batch-plain', label: 'ordinary' },
            { uuid: 'binary-batch-a', src: { $binary: 0 }, $binary: [Uint8Array.from([1])] },
            { uuid: 'binary-batch-b', src: { $binary: 0 }, $binary: [Uint8Array.from([2])] }
        ] })
        assert.equal(result.success, true, result.error?.join('; '))
        assert.deepEqual(result.object.map(value => value.uuid), ['binary-batch-plain', 'binary-batch-a', 'binary-batch-b'])
        assert.equal(Object.hasOwn(result.object[0], '$binary'), false)
        assert.deepEqual(result.object.slice(1).map(value => value.src.$binary), [0, 0])
        assert.notEqual(result.object[1].$binary[0], result.object[2].$binary[0])
        assert.deepEqual(result.object.slice(1).map(value => [...value.$binary[0]]), [[1], [2]])
        const roundTrip = decodeSegments(encodeSegments({ ...result, execute: 'db.object.create' }, { operators: false }), { operators: false })
        assert.deepEqual(roundTrip.object.map(value => value.uuid), ['binary-batch-plain', 'binary-batch-a', 'binary-batch-b'])
        assert.deepEqual(roundTrip.object.slice(1).map(value => [...value.$binary[0]]), [[1], [2]])
        assert.equal(persistence.events.filter(event => event.kind === 'binary').length, 2)
        const before = persistence.events.filter(event => event.kind === 'binary').length
        const rejected = await tree.execute({ ...scope, execute: 'object.create', object: [
            { uuid: 'binary-preflight-plain', label: 'never publish' },
            { uuid: 'binary-preflight-bad', src: { $binary: 'caller-owned-id' } }
        ] })
        assert.equal(rejected.success, false)
        assert.match(rejected.error.join('; '), /unauthorized persistent binary reference/)
        assert.equal(persistence.events.filter(event => event.kind === 'binary').length, before)
        assert.equal(disk.readLeaf('binary-preflight-plain'), undefined)
        assert.equal(disk.readLeaf('binary-preflight-bad'), undefined)
    } finally { await tree.close(); await persistence.idle() }
})

test('no-match upsert returns application binary references without changing resident or persisted references', async () => {
    const disk = new MemoryDisk()
    const persistence = observe(disk)
    const tree = await createTestTree({ persistence })
    try {
        const view = new Uint8Array([8, 9, 10]).subarray(1)
        const result = await tree.execute({ ...scope, execute: 'object.update', upsert: true,
            object: { uuid: 'binary-upsert-response', nested: [{ preview: { $binary: 0 } }], $binary: [view] } })
        assert.equal(result.success, true, result.error?.join('; '))
        assert.equal(result.object[0].nested[0].preview.$binary, 0)
        assert.equal(result.object[0].$binary[0], view)
        const roundTrip = decodeSegments(encodeSegments({ ...result, execute: 'db.object.update' }, { operators: false }), { operators: false })
        assert.equal(roundTrip.object[0].nested[0].preview.$binary, 0)
        assert.deepEqual([...roundTrip.object[0].$binary[0]], [9, 10])
        assert.equal(persistence.events.some(event => event.kind === 'binary-read'), false)
        const resident = await tree.leaves.get('binary-upsert-response')
        const persistentId = resident.nested[0].preview.$binary
        assert.equal(typeof persistentId, 'string')
        assert.equal(Object.hasOwn(resident, '$binary'), false)
        await waitForIndex(tree)
        await persistence.idle()
        const stored = JSON.parse(disk.readLeaf('binary-upsert-response')).object
        assert.equal(stored.nested[0].preview.$binary, persistentId)
        assert.equal(Object.hasOwn(stored, '$binary'), false)
        assert.deepEqual([...disk.files.get(persistencePath(address(persistentId)))], [9, 10])

        const filtered = await tree.execute({ ...scope, execute: 'object.update', upsert: true,
            filter: { query: { slug: 'filtered-upsert' }, limit: 0 },
            object: { slug: 'filtered-upsert', preview: { $binary: 0 }, $binary: [new Uint8Array([11])] } })
        assert.equal(filtered.success, true, filtered.error?.join('; '))
        assert.equal(filtered.object[0].preview.$binary, 0)
        assert.deepEqual([...filtered.object[0].$binary[0]], [11])
    } finally { await tree.close(); await persistence.idle() }
})

test('binary response is returned before pending Leaf persistence and does not retain bytes on the resident Leaf', async () => {
    let enteredResolve
    let release
    const entered = new Promise(resolve => { enteredResolve = resolve })
    const gate = new Promise(resolve => { release = resolve })
    const disk = new MemoryDisk()
    const persistence = observe(disk, async request => {
        if (request.kind === 'leaf' && request.operation === 'write') {
            enteredResolve()
            await gate
        }
    })
    const tree = await createTestTree({ persistence })
    try {
        const view = new Uint8Array([31, 32, 33]).subarray(1)
        const result = await tree.execute({ ...scope, execute: 'object.create', object: {
            uuid: 'response-before-leaf-write', src: { $binary: 0 }, $binary: [view]
        } })
        await entered
        assert.equal(result.success, true, result.error?.join('; '))
        assert.equal(result.object[0].src.$binary, 0)
        assert.equal(result.object[0].$binary[0], view)
        const read = await tree.execute({ ...scope, execute: 'object.read', object: { uuid: 'response-before-leaf-write' } })
        assert.equal(read.success, true, read.error?.join('; '))
        assert.deepEqual([...read.object[0].$binary[0]], [32, 33])
        const resident = await tree.leaves.get('response-before-leaf-write')
        assert.equal(typeof resident.src.$binary, 'string')
        assert.equal(Object.hasOwn(resident, '$binary'), false)
        assert.equal(JSON.stringify(resident).includes('32,33'), false)
    } finally { release(); await tree.close(); await persistence.idle() }
})

test('structural batch validation completes before any resource write', async () => {
    const disk = new MemoryDisk()
    const persistence = observe(disk)
    const tree = await createTestTree({ persistence })
    try {
        const result = await tree.execute({ ...scope, execute: 'array.create', array: [
            { name: 'duplicate-binary-array', src: { $binary: 0 }, $binary: [Uint8Array.from([1])] },
            { name: 'duplicate-binary-array', src: { $binary: 0 }, $binary: [Uint8Array.from([2])] }
        ] })
        assert.equal(result.success, false)
        assert.match(result.error.join('; '), /Invalid or duplicate seed name/)
        assert.equal(persistence.events.some(event => event.kind === 'binary'), false)
    } finally { await tree.close(); await persistence.idle() }
})

test('a rejected later resource write leaves no referencing Leaf and may leave an earlier resource orphaned', async () => {
    const disk = new MemoryDisk()
    let writes = 0
    const persistence = observe(disk, request => {
        if (request.kind === 'binary' && request.operation === 'write' && ++writes === 2)
            return { handled: true, value: { accepted: false } }
    })
    const tree = await createTestTree({ persistence })
    try {
        const result = await tree.execute({ ...scope, execute: 'object.create', object: {
            uuid: 'binary-partial-write', first: { $binary: 0 }, second: { $binary: 1 },
            $binary: [Uint8Array.from([10]), Uint8Array.from([20])]
        } })
        assert.equal(result.success, false)
        assert.match(result.error.join('; '), /Binary resource write was not accepted/)
        await waitForIndex(tree)
        await persistence.idle()
        assert.equal(disk.readLeaf('binary-partial-write'), undefined)
        assert.equal(persistence.events.filter(event => event.kind === 'binary').length, 1)
        assert.deepEqual(bytes(disk.files.get(persistencePath(address(persistence.events.find(event => event.kind === 'binary').uuid)))), Buffer.from([10]))
        assert.equal(tree.pendingIndexCount, 0)
    } finally { await tree.close(); await persistence.idle() }
})

test('first rejected and thrown resource writes never publish a Leaf', async () => {
    for (const failure of ['rejected', 'thrown']) {
        const disk = new MemoryDisk()
        const persistence = observe(disk, request => {
            if (request.kind !== 'binary' || request.operation !== 'write') return
            if (failure === 'thrown') throw new Error('binary disk unavailable')
            return { handled: true, value: { accepted: false } }
        })
        const tree = await createTestTree({ persistence })
        try {
            const result = await tree.execute({ ...scope, execute: 'object.create', object: {
                uuid: `binary-first-failure-${failure}`, src: { $binary: 0 }, $binary: [Uint8Array.from([30])]
            } })
            assert.equal(result.success, false)
            assert.match(result.error.join('; '), failure === 'thrown' ? /binary disk unavailable/ : /was not accepted/)
            await waitForIndex(tree)
            await persistence.idle()
            assert.equal(disk.readLeaf(`binary-first-failure-${failure}`), undefined)
            assert.equal(persistence.events.some(event => event.kind === 'binary'), false)
            assert.equal(tree.pendingIndexCount, 0)
        } finally { await tree.close(); await persistence.idle() }
    }
})

test('a later batch resource failure can leave earlier ordinary records published', async () => {
    const disk = new MemoryDisk()
    const persistence = observe(disk, request => request.kind === 'binary' && request.operation === 'write'
        ? { handled: true, value: { accepted: false } } : undefined)
    const tree = await createTestTree({ persistence })
    try {
        const result = await tree.execute({ ...scope, execute: 'object.create', object: [
            { uuid: 'batch-earlier-ordinary', label: 'published' },
            { uuid: 'batch-later-binary', src: { $binary: 0 }, $binary: [Uint8Array.from([9])] }
        ] })
        assert.equal(result.success, false)
        await waitForIndex(tree)
        await persistence.idle()
        assert.ok(disk.readLeaf('batch-earlier-ordinary'))
        assert.equal(disk.readLeaf('batch-later-binary'), undefined)
        assert.equal(result.object.length, 0)
    } finally { await tree.close(); await persistence.idle() }
})

test('publication collision after binary acceptance leaves the accepted resource unreachable', async () => {
    const disk = new MemoryDisk()
    let started
    let release
    const entered = new Promise(resolve => { started = resolve })
    const gate = new Promise(resolve => { release = resolve })
    const persistence = observe(disk, async request => {
        if (request.kind === 'binary' && request.operation === 'write') {
            started()
            await gate
        }
    })
    const tree = await createTestTree({ persistence })
    try {
        const pending = tree.execute({ ...scope, execute: 'object.create', object: {
            uuid: 'publication-race', src: { $binary: 0 }, $binary: [Uint8Array.from([7, 8, 9])]
        } })
        await entered
        const collision = await tree.execute({ ...scope, execute: 'object.create', object: { uuid: 'publication-race', label: 'winner' } })
        assert.equal(collision.success, true, collision.error?.join('; '))
        release()
        const failed = await pending
        assert.equal(failed.success, false)
        assert.match(failed.error.join('; '), /Leaf UUID already exists/)
        assert.equal(persistence.events.filter(event => event.kind === 'binary').length, 1)
        const stored = await tree.execute({ ...scope, execute: 'object.read', object: { uuid: 'publication-race' } })
        assert.equal(stored.object[0].label, 'winner')
        assert.equal(Object.hasOwn(stored.object[0], 'src'), false)
    } finally { release(); await tree.close(); await persistence.idle() }
})

test('accepted managed binary resources survive persistence drain and cold restart', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-binary-create-'))
    const persistence = await init({ directory, onError: error => { throw error } })
    let tree
    let reopened
    let restartedTree
    t.after(async () => {
        await tree?.close()
        await restartedTree?.close()
        await persistence.idle()
        await reopened?.idle()
        await rm(directory, { recursive: true, force: true })
    })
    tree = await createTestTree({ persistence })
    const view = Uint8Array.from([90, 0, 1, 127, 255, 91]).subarray(1, 5)
    const result = await tree.execute({ ...scope, execute: 'object.create', object: {
        uuid: 'binary-cold-restart', name: 'persisted', src: { $binary: 0 }, $binary: [view]
    } })
    assert.equal(result.success, true, result.error?.join('; '))
    assert.equal(result.object[0].src.$binary, 0)
    const id = (await tree.leaves.get('binary-cold-restart')).src.$binary
    await waitForIndex(tree)
    await persistence.idle()
    const binaryPath = join(directory, persistencePath(address(id)))
    assert.deepEqual(await readFile(binaryPath), bytes(view))
    const leafPath = join(directory, persistencePath({ operation: 'read', kind: 'leaf', organizationId: scope.organizationId,
        seeds: { storage: scope.storage, database: scope.database, array: scope.array }, uuid: 'binary-cold-restart' }))
    const leafEnvelope = JSON.parse(await readFile(leafPath, 'utf8'))
    assert.equal(leafEnvelope.object.src.$binary, id)
    assert.equal(Object.hasOwn(leafEnvelope.object, '$binary'), false)
    await tree.close()
    reopened = await init({ directory, onError: error => { throw error } })
    restartedTree = await createTestTree({ persistence: reopened })
    const read = await restartedTree.execute({ ...scope, execute: 'object.read', object: { uuid: 'binary-cold-restart' } })
    assert.equal(read.success, true, read.error?.join('; '))
    assert.equal(read.object[0].src.$binary, 0)
    assert.deepEqual([...read.object[0].$binary[0]], [...view])
    assert.deepEqual(await reopened.execute({ ...address(id), bytes: true }), bytes(view))
})
