import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTestTree } from '../test-support/tree.mjs'
import { MemoryDisk } from '../test-support/memory-disk.mjs'
import { init, persistencePath } from '../src/server/persistence/index.js'
import { waitForIndex } from './benchmarks/shared/wait-for-index.mjs'

const scope = { organizationId: 'standalone', storage: 'test', database: 'app', array: 'binary-update' }
const address = uuid => ({ operation: 'read', kind: 'binary', organizationId: scope.organizationId,
    seeds: { storage: scope.storage, database: scope.database, array: scope.array }, uuid })
const bytes = value => Buffer.from(value.buffer, value.byteOffset, value.byteLength)

function observe(disk, intercept = () => undefined) {
    const events = []
    return {
        events,
        async execute(request) {
            if (request.kind === 'binary') events.push({ operation: request.operation, uuid: request.uuid, data: request.data })
            const result = await intercept(request, events)
            if (result?.handled) return result.value
            return disk.execute(request)
        },
        idle: () => disk.idle()
    }
}

const create = (tree, object) => tree.execute({ ...scope, execute: 'object.create', object })
const update = (tree, object, options = {}) => tree.execute({ ...scope, execute: 'object.update', ...options, object })

async function resourceBytes(disk, uuid) {
    return disk.files.get(persistencePath(address(uuid)))
}

test('direct UUID update replaces and adds nested binary resources without copying views', async () => {
    const disk = new MemoryDisk()
    const persistence = observe(disk)
    const tree = await createTestTree({ persistence })
    try {
        const created = await create(tree, { uuid: 'binary-update-main', title: 'before',
            src: { $binary: 0 }, retained: { src: { $binary: 0 } }, $binary: [Uint8Array.from([7, 8])] })
        assert.equal(created.success, true, created.error?.join('; '))
        await waitForIndex(tree)
        const resident = await tree.leaves.get('binary-update-main')
        const oldId = resident.retained.src.$binary
        const oldData = await resourceBytes(disk, oldId)
        const backing = new Uint8Array([99, 1, 2, 3, 88])
        const view = backing.subarray(1, 4)
        const second = Uint8Array.from([4, 5])
        const empty = new Uint8Array(0)
        const writesBefore = persistence.events.filter(event => event.operation === 'write').length
        const readsBefore = persistence.events.filter(event => event.operation === 'read').length

        const result = await update(tree, { uuid: 'binary-update-main', $update: { $set: {
            title: 'after', src: { $binary: 0 }, nested: { copies: [{ src: { $binary: 1 } }, { src: { $binary: 1 } }], empty: { $binary: 2 } }
        } }, $binary: [view, second, empty] })
        assert.equal(result.success, true, result.error?.join('; '))
        assert.equal(persistence.events.filter(event => event.operation === 'write').length - writesBefore, 3)
        assert.equal(persistence.events.filter(event => event.operation === 'read').length - readsBefore, 0)
        assert.equal(typeof result.object[0].src.$binary, 'string', 'update response retains the internal reference representation until a later read')
        assert.equal(Object.hasOwn(result.object[0], '$binary'), false)

        const newIds = [result.object[0].src.$binary, result.object[0].nested.copies[0].src.$binary,
            result.object[0].nested.empty.$binary]
        assert.equal(result.object[0].nested.copies[1].src.$binary, newIds[1])
        assert.equal(new Set(newIds).size, 3)
        const writeEvents = persistence.events.filter(event => event.operation === 'write').slice(-3)
        assert.equal(writeEvents[0].data, view)
        assert.equal(writeEvents[0].data.buffer, backing.buffer)
        assert.equal(writeEvents[0].data.byteOffset, 1)
        assert.equal(writeEvents[0].data.byteLength, 3)
        assert.equal(writeEvents[1].data, second)
        assert.equal(writeEvents[2].data, empty)
        assert.deepEqual([...bytes(await resourceBytes(disk, newIds[0]))], [1, 2, 3])
        assert.deepEqual([...bytes(await resourceBytes(disk, newIds[1]))], [4, 5])
        assert.deepEqual([...bytes(await resourceBytes(disk, newIds[2]))], [])
        assert.deepEqual([...bytes(oldData)], [7, 8], 'replaced and retained physical resources remain available')

        await waitForIndex(tree)
        await persistence.idle()
        const read = await tree.execute({ ...scope, execute: 'object.read', object: { uuid: 'binary-update-main' } })
        assert.equal(read.success, true, read.error?.join('; '))
        assert.equal(read.object[0].title, 'after')
        const dataAt = reference => read.object[0].$binary[reference.$binary]
        assert.deepEqual([...dataAt(read.object[0].src)], [1, 2, 3])
        assert.deepEqual([...dataAt(read.object[0].nested.copies[0].src)], [4, 5])
        assert.deepEqual([...dataAt(read.object[0].nested.copies[1].src)], [4, 5])
        assert.deepEqual([...dataAt(read.object[0].nested.empty)], [])
        assert.deepEqual([...dataAt(read.object[0].retained.src)], [7, 8])
        assert.notEqual(read.object[0].src.$binary, read.object[0].retained.src.$binary)
    } finally { await tree.close(); await persistence.idle() }
})

test('multiple per-object binary updates keep each Leaf resource identity independent', async () => {
    const disk = new MemoryDisk()
    const persistence = observe(disk)
    const tree = await createTestTree({ persistence })
    try {
        await create(tree, [{ uuid: 'binary-batch-a', label: 'a' }, { uuid: 'binary-batch-b', label: 'b' }])
        await waitForIndex(tree)
        const backing = Uint8Array.from([99, 10, 11, 88])
        const view = backing.subarray(1, 3)
        const ordinaryView = Uint8Array.from([20, 21])
        const result = await update(tree, [
            { uuid: 'binary-batch-a', $update: { $set: { src: { $binary: 0 }, label: 'a-updated' } }, $binary: [view] },
            { uuid: 'binary-batch-b', src: { $binary: 0 }, label: 'b-updated', $binary: [view] },
            { uuid: 'binary-batch-missing', src: { $binary: 0 }, $binary: [ordinaryView] }
        ])
        assert.equal(result.success, true, result.error?.join('; '))
        assert.equal(result.object.length, 2)
        assert.equal(persistence.events.filter(event => event.operation === 'write').length, 2)
        const ids = result.object.map(object => object.src.$binary)
        assert.equal(new Set(ids).size, 2)
        const writes = persistence.events.filter(event => event.operation === 'write')
        assert.equal(writes[0].data, view)
        assert.equal(writes[1].data, view)
        assert.equal(writes[0].data.buffer, backing.buffer)
        assert.equal(writes[0].data.byteOffset, view.byteOffset)
        assert.deepEqual([...bytes(await resourceBytes(disk, ids[0]))], [10, 11])
        assert.deepEqual([...bytes(await resourceBytes(disk, ids[1]))], [10, 11])
        assert.equal((await tree.leaves.get('binary-batch-a')).label, 'a-updated')
        assert.equal((await tree.leaves.get('binary-batch-b')).label, 'b-updated')
        assert.equal(await tree.leaves.get('binary-batch-missing'), undefined)
    } finally { await tree.close(); await persistence.idle() }
})

test('global filtered binary updates clone references per Leaf and preserve byte views', async () => {
    const disk = new MemoryDisk()
    const persistence = observe(disk)
    const tree = await createTestTree({ persistence })
    try {
        await create(tree, [
            { uuid: 'binary-filter-a', category: 'documents', title: 'a' },
            { uuid: 'binary-filter-b', category: 'documents', title: 'b' },
            { uuid: 'binary-filter-outside', category: 'images', title: 'outside' }
        ])
        await waitForIndex(tree)
        const backing = Uint8Array.from([7, 8, 9, 10])
        const first = backing.subarray(1, 3)
        const empty = new Uint8Array(0)
        const result = await update(tree, {}, { $update: { $set: {
            src: { $binary: 0 }, copies: [{ src: { $binary: 0 } }, { src: { $binary: 1 } }], title: 'replaced'
        }, $binary: [first, empty] }, filter: { query: { category: 'documents' }, limit: 0 } })
        assert.equal(result.success, true, result.error?.join('; '))
        assert.equal(result.object.length, 2)
        const writes = persistence.events.filter(event => event.operation === 'write')
        assert.equal(writes.length, 4)
        assert.ok(writes.every(event => event.data === first || event.data === empty))
        assert.equal(writes.filter(event => event.data === first).length, 2)
        assert.equal(writes.filter(event => event.data === empty).length, 2)
        const ids = result.object.map(object => object.src.$binary)
        assert.equal(new Set(ids).size, 2)
        for (const [index, object] of result.object.entries()) {
            assert.equal(object.copies[0].src.$binary, object.src.$binary)
            assert.equal(new Set([object.src.$binary, object.copies[1].src.$binary]).size, 2)
            assert.equal(object.title, 'replaced')
            assert.deepEqual([...bytes(await resourceBytes(disk, object.src.$binary))], [8, 9])
            assert.deepEqual([...bytes(await resourceBytes(disk, object.copies[1].src.$binary))], [])
            assert.notEqual(object.src.$binary, result.object[1 - index].src.$binary)
        }
        assert.equal((await tree.leaves.get('binary-filter-outside')).title, 'outside')
        assert.equal(result.object[0].copies[0], result.object[0].copies[0])
        result.object[0].copies[0].extra = true
        assert.equal(Object.hasOwn(result.object[1].copies[0], 'extra'), false)
        assert.equal(writes[0].data.buffer, backing.buffer)
        assert.equal(writes[0].data.byteOffset, 1)
        assert.equal(writes[0].data.byteLength, 2)
    } finally { await tree.close(); await persistence.idle() }
})

test('binary upserts support existing UUID and filter matches plus no-match creation', async () => {
    const disk = new MemoryDisk()
    const persistence = observe(disk)
    const tree = await createTestTree({ persistence })
    try {
        await create(tree, [
            { uuid: 'binary-upsert-existing-uuid', category: 'uuid', count: 0, src: { $binary: 0 }, $binary: [Uint8Array.from([1])] },
            { uuid: 'binary-upsert-existing-filter', category: 'filter', count: 0 }
        ])
        await waitForIndex(tree)
        const uuidResult = await update(tree, { uuid: 'binary-upsert-existing-uuid', count: 1,
            src: { $binary: 0 }, $binary: [Uint8Array.from([2])] }, { upsert: true })
        assert.equal(uuidResult.success, true, uuidResult.error?.join('; '))
        const filterResult = await update(tree, {}, { upsert: true,
            filter: { query: { category: 'filter' }, limit: 0 },
            $update: { $set: { src: { $binary: 0 }, count: 2 }, $binary: [Uint8Array.from([3])] } })
        assert.equal(filterResult.success, true, filterResult.error?.join('; '))
        assert.equal(filterResult.object.length, 1)
        const created = await update(tree, { category: 'new', value: 'local', count: 1, src: { $binary: 0 },
            $update: { $inc: { count: 2 } }, $binary: [Uint8Array.from([4])] }, { upsert: true,
            $update: { $set: { global: { src: { $binary: 0 } }, value: 'global' }, $binary: [Uint8Array.from([5])] } })
        assert.equal(created.success, true, created.error?.join('; '))
        assert.equal(created.object.length, 1)
        assert.deepEqual([...created.object[0].$binary[0]], [4])
        assert.deepEqual([...created.object[0].$binary[1]], [5])
        assert.equal(created.object[0].src.$binary, 0)
        assert.equal(created.object[0].global.src.$binary, 1)
        assert.equal(created.object[0].value, 'global')
        assert.equal(created.object[0].count, 3)
        const filteredCreate = await update(tree, {}, { upsert: true,
            filter: { query: { category: 'filter-created' }, limit: 0 },
            $update: { $set: { category: 'filter-created', src: { $binary: 0 } }, $binary: [Uint8Array.from([6])] } })
        assert.equal(filteredCreate.success, true, filteredCreate.error?.join('; '))
        assert.deepEqual([...filteredCreate.object[0].$binary[0]], [6])
        assert.equal(persistence.events.filter(event => event.operation === 'write').length, 6)
        const read = await tree.execute({ ...scope, execute: 'object.read', object: { uuid: 'binary-upsert-existing-uuid' } })
        assert.deepEqual([...read.object[0].$binary[0]], [2])
        const filterRead = await tree.execute({ ...scope, execute: 'object.read', object: { uuid: 'binary-upsert-existing-filter' } })
        assert.deepEqual([...filterRead.object[0].$binary[0]], [3])
    } finally { await tree.close(); await persistence.idle() }
})

test('overwritten global binary operators preserve update merge precedence without unused writes', async () => {
    const disk = new MemoryDisk()
    const persistence = observe(disk)
    const tree = await createTestTree({ persistence })
    try {
        await create(tree, { uuid: 'binary-operator-collision', value: 'before' })
        const result = await update(tree, { uuid: 'binary-operator-collision', $update: { $set: { value: 'object' } } }, {
            $update: { $set: { value: 'global', src: { $binary: 0 } }, $binary: [Uint8Array.from([9])] }
        })
        assert.equal(result.success, true, result.error?.join('; '))
        assert.equal((await tree.leaves.get('binary-operator-collision')).value, 'object')
        assert.equal(Object.hasOwn(await tree.leaves.get('binary-operator-collision'), 'src'), false)
        assert.equal(persistence.events.filter(event => event.operation === 'write').length, 0)
    } finally { await tree.close(); await persistence.idle() }
})

test('global filtered binary input is validated with no matches and supports a single match', async () => {
    const disk = new MemoryDisk()
    const persistence = observe(disk)
    const tree = await createTestTree({ persistence })
    try {
        await create(tree, [{ uuid: 'binary-filter-single', category: 'single' }])
        await waitForIndex(tree)
        const noMatch = await update(tree, {}, { $update: { $set: { src: { $binary: 0 } }, $binary: [Uint8Array.from([1])] },
            filter: { query: { category: 'absent' }, limit: 0 } })
        assert.equal(noMatch.success, true, noMatch.error?.join('; '))
        assert.equal(noMatch.object.length, 0)
        const invalid = await update(tree, {}, { $update: { $set: { src: { $binary: 0 } }, $binary: [Uint8Array.from([2]), Uint8Array.from([3])] },
            filter: { query: { category: 'absent' }, limit: 0 } })
        assert.equal(invalid.success, false)
        assert.match(invalid.error.join('; '), /unreferenced object binary section/)
        assert.equal(persistence.events.filter(event => event.operation === 'write').length, 0)
        const single = await update(tree, {}, { $update: { $set: { src: { $binary: 0 } }, $binary: [new Uint8Array(0)] },
            filter: { query: { category: 'single' }, limit: 0 } })
        assert.equal(single.success, true, single.error?.join('; '))
        assert.equal(single.object.length, 1)
        assert.equal(persistence.events.filter(event => event.operation === 'write').length, 1)
        assert.deepEqual([...bytes(await resourceBytes(disk, single.object[0].src.$binary))], [])
    } finally { await tree.close(); await persistence.idle() }
})

test('later resource acceptance failure preserves earlier multi-object success and rejects the later Leaf', async () => {
    const disk = new MemoryDisk()
    let writes = 0
    const persistence = observe(disk, request => {
        if (request.kind === 'binary' && request.operation === 'write' && ++writes === 2)
            return { handled: true, value: { accepted: false } }
    })
    const tree = await createTestTree({ persistence })
    try {
        await create(tree, [{ uuid: 'binary-partial-a', title: 'before-a' }, { uuid: 'binary-partial-b', title: 'before-b' }])
        const result = await update(tree, [
            { uuid: 'binary-partial-a', title: 'after-a', src: { $binary: 0 }, $binary: [Uint8Array.from([31])] },
            { uuid: 'binary-partial-b', title: 'after-b', src: { $binary: 0 }, $binary: [Uint8Array.from([32])] }
        ])
        assert.equal(result.success, false)
        assert.match(result.error.join('; '), /not accepted/)
        assert.equal(result.object.length, 1)
        assert.equal((await tree.leaves.get('binary-partial-a')).title, 'after-a')
        assert.equal((await tree.leaves.get('binary-partial-b')).title, 'before-b')
        assert.equal(persistence.events.filter(event => event.operation === 'write').length, 2)
    } finally { await tree.close(); await persistence.idle() }
})

test('later filtered resource acceptance failure leaves earlier global update accepted only', async () => {
    const disk = new MemoryDisk()
    let writes = 0
    const persistence = observe(disk, request => {
        if (request.kind === 'binary' && request.operation === 'write' && ++writes === 2)
            return { handled: true, value: { accepted: false } }
    })
    const tree = await createTestTree({ persistence })
    try {
        await create(tree, [{ uuid: 'binary-filter-partial-a', group: 'partial', count: 0 },
            { uuid: 'binary-filter-partial-b', group: 'partial', count: 0 }])
        await waitForIndex(tree)
        const result = await update(tree, {}, { filter: { query: { group: 'partial' }, limit: 0 },
            $update: { $inc: { count: 2 }, $set: { src: { $binary: 0 } }, $binary: [Uint8Array.from([61])] } })
        assert.equal(result.success, false)
        assert.match(result.error.join('; '), /not accepted/)
        assert.equal(result.object.length, 1)
        const leaves = await Promise.all(['binary-filter-partial-a', 'binary-filter-partial-b'].map(uuid => tree.leaves.get(uuid)))
        assert.deepEqual(leaves.map(leaf => leaf.count), [2, 0])
        assert.equal(Object.hasOwn(leaves[0], 'src'), true)
        assert.equal(Object.hasOwn(leaves[1], 'src'), false)
    } finally { await tree.close(); await persistence.idle() }
})

test('multi-object, filtered, and existing upsert acceptance reconcile concurrent ordinary updates', async () => {
    for (const mode of ['multi', 'filtered', 'upsert']) {
        const disk = new MemoryDisk()
        let delay = false
        let entered
        let release
        const started = new Promise(resolve => { entered = resolve })
        const gate = new Promise(resolve => { release = resolve })
        const persistence = observe(disk, async request => {
            if (delay && request.kind === 'binary' && request.operation === 'write') {
                entered()
                await gate
            }
        })
        const tree = await createTestTree({ persistence })
        try {
            await create(tree, [{ uuid: `binary-concurrent-${mode}-a`, group: 'concurrent', count: 0 },
                { uuid: `binary-concurrent-${mode}-b`, group: 'concurrent', count: 0 }])
            await waitForIndex(tree)
            delay = true
            let incoming
            if (mode === 'multi') incoming = update(tree, [
                { uuid: `binary-concurrent-${mode}-a`, $update: { $inc: { count: 3 }, $set: { src: { $binary: 0 } } }, $binary: [Uint8Array.from([71])] },
                { uuid: `binary-concurrent-${mode}-b`, $update: { $inc: { count: 3 }, $set: { src: { $binary: 0 } } }, $binary: [Uint8Array.from([72])] }
            ])
            else if (mode === 'filtered') incoming = update(tree, {}, { filter: { query: { group: 'concurrent' }, limit: 0 },
                $update: { $inc: { count: 3 }, $set: { src: { $binary: 0 } }, $binary: [Uint8Array.from([73])] } })
            else incoming = update(tree, { uuid: `binary-concurrent-${mode}-a`, $update: {
                $inc: { count: 3 }, $set: { src: { $binary: 0 } }
            }, $binary: [Uint8Array.from([74])] }, { upsert: true })
            await started
            const concurrent = await update(tree, { uuid: `binary-concurrent-${mode}-a`, $update: { $inc: { count: 5 } } })
            assert.equal(concurrent.success, true, concurrent.error?.join('; '))
            release()
            const result = await incoming
            assert.equal(result.success, true, result.error?.join('; '))
            const first = await tree.leaves.get(`binary-concurrent-${mode}-a`)
            assert.equal(first.count, 8)
            assert.equal(typeof first.src.$binary, 'string')
            if (mode !== 'upsert') assert.equal((await tree.leaves.get(`binary-concurrent-${mode}-b`)).count, 3)
            assert.equal(persistence.events.filter(event => event.operation === 'write').length, mode === 'multi' ? 2 : mode === 'filtered' ? 2 : 1)
        } finally { release(); await tree.close(); await persistence.idle() }
    }
})

test('ordinary filtered and upsert metadata updates retain binary references without binary I/O', async () => {
    const disk = new MemoryDisk()
    const persistence = observe(disk)
    const tree = await createTestTree({ persistence })
    try {
        await create(tree, [
            { uuid: 'binary-metadata-filter-a', category: 'metadata', count: 1, src: { $binary: 0 }, $binary: [Uint8Array.from([51])] },
            { uuid: 'binary-metadata-filter-b', category: 'metadata', count: 2, src: { $binary: 0 }, $binary: [Uint8Array.from([52])] }
        ])
        await waitForIndex(tree)
        const before = new Map()
        for (const uuid of ['binary-metadata-filter-a', 'binary-metadata-filter-b'])
            before.set(uuid, (await tree.leaves.get(uuid)).src.$binary)
        const writesBefore = persistence.events.filter(event => event.operation === 'write').length
        const readsBefore = persistence.events.filter(event => event.operation === 'read').length
        const filtered = await update(tree, {}, { filter: { query: { category: 'metadata' }, limit: 0 },
            $update: { $inc: { count: 3 } } })
        const upsert = await update(tree, { uuid: 'binary-metadata-filter-a', title: 'upsert metadata' }, { upsert: true })
        assert.equal(filtered.success, true, filtered.error?.join('; '))
        assert.equal(filtered.object.length, 2)
        assert.equal(upsert.success, true, upsert.error?.join('; '))
        assert.equal(persistence.events.filter(event => event.operation === 'write').length, writesBefore)
        assert.equal(persistence.events.filter(event => event.operation === 'read').length, readsBefore)
        const first = await tree.leaves.get('binary-metadata-filter-a')
        const second = await tree.leaves.get('binary-metadata-filter-b')
        assert.equal(first.src.$binary, before.get('binary-metadata-filter-a'))
        assert.equal(second.src.$binary, before.get('binary-metadata-filter-b'))
        assert.equal(first.count, 4)
        assert.equal(second.count, 5)
    } finally { await tree.close(); await persistence.idle() }
})

test('metadata-only and operator updates on a binary-bearing Leaf do no binary I/O', async () => {
    const disk = new MemoryDisk()
    const persistence = observe(disk)
    const tree = await createTestTree({ persistence })
    try {
        const created = await create(tree, { uuid: 'binary-metadata-only', count: 1, src: { $binary: 0 }, $binary: [Uint8Array.from([3])] })
        assert.equal(created.success, true, created.error?.join('; '))
        const beforeId = (await tree.leaves.get('binary-metadata-only')).src.$binary
        const binaryEvents = persistence.events.filter(event => event.operation === 'write' || event.operation === 'read').length
        const metadata = await update(tree, { uuid: 'binary-metadata-only', title: 'metadata' })
        const operator = await update(tree, { uuid: 'binary-metadata-only', $update: { $inc: { count: 2 } } })
        assert.equal(metadata.success, true, metadata.error?.join('; '))
        assert.equal(operator.success, true, operator.error?.join('; '))
        assert.equal(operator.object[0].count, 3)
        assert.equal((await tree.leaves.get('binary-metadata-only')).src.$binary, beforeId)
        assert.equal(persistence.events.filter(event => event.operation === 'write' || event.operation === 'read').length, binaryEvents)
    } finally { await tree.close(); await persistence.idle() }
})

test('unauthorized references and missing targets fail before binary acceptance', async () => {
    const disk = new MemoryDisk()
    const persistence = observe(disk)
    const tree = await createTestTree({ persistence })
    try {
        await create(tree, { uuid: 'binary-auth-target', title: 'before' })
        const unauthorized = await update(tree, { uuid: 'binary-auth-target', src: { $binary: 'caller-reference' } })
        const missing = await update(tree, { uuid: 'binary-missing-target', src: { $binary: 0 }, $binary: [Uint8Array.from([1])] })
        assert.equal(unauthorized.success, false)
        assert.match(unauthorized.error.join('; '), /unauthorized persistent binary reference/)
        assert.equal(missing.success, false)
        assert.match(missing.error.join('; '), /not found/)
        assert.equal(persistence.events.some(event => event.operation === 'write'), false)
        assert.equal((await tree.leaves.get('binary-auth-target')).title, 'before')
    } finally { await tree.close(); await persistence.idle() }
})

test('rejected and thrown resource acceptance prevent Leaf mutation', async () => {
    for (const failure of ['rejected', 'thrown']) {
        const disk = new MemoryDisk()
        const persistence = observe(disk, request => {
            if (request.kind !== 'binary' || request.operation !== 'write') return
            if (failure === 'thrown') throw new Error('binary write unavailable')
            return { handled: true, value: { accepted: false } }
        })
        const tree = await createTestTree({ persistence })
        try {
            await create(tree, { uuid: `binary-accept-${failure}`, title: 'before' })
            const result = await update(tree, { uuid: `binary-accept-${failure}`, title: 'after',
                src: { $binary: 0 }, $binary: [Uint8Array.from([2])] })
            assert.equal(result.success, false)
            assert.match(result.error.join('; '), failure === 'thrown' ? /binary write unavailable/ : /not accepted/)
            assert.equal((await tree.leaves.get(`binary-accept-${failure}`)).title, 'before')
            assert.equal(persistence.events.filter(event => event.operation === 'write').length, 1)
        } finally { await tree.close(); await persistence.idle() }
    }
})

test('later acceptance failure can leave an earlier resource orphaned but does not mutate the Leaf', async () => {
    const disk = new MemoryDisk()
    let writes = 0
    const persistence = observe(disk, request => {
        if (request.kind === 'binary' && request.operation === 'write' && ++writes === 2)
            return { handled: true, value: { accepted: false } }
    })
    const tree = await createTestTree({ persistence })
    try {
        await create(tree, { uuid: 'binary-partial-update', title: 'before' })
        const result = await update(tree, { uuid: 'binary-partial-update', title: 'after', first: { $binary: 0 },
            second: { $binary: 1 }, $binary: [Uint8Array.from([10]), Uint8Array.from([20])] })
        assert.equal(result.success, false)
        assert.match(result.error.join('; '), /not accepted/)
        assert.equal((await tree.leaves.get('binary-partial-update')).title, 'before')
        assert.equal(persistence.events.filter(event => event.operation === 'write').length, 2)
        const accepted = persistence.events.filter(event => event.operation === 'write')[0]
        assert.deepEqual([...bytes(await resourceBytes(disk, accepted.uuid))], [10])
    } finally { await tree.close(); await persistence.idle() }
})

test('schema and unique validation still run after binary acceptance', async () => {
    const disk = new MemoryDisk()
    const persistence = observe(disk)
    const tree = await createTestTree({ persistence })
    try {
        const array = await tree.execute({ ...scope, execute: 'array.create', array: {
            name: scope.array, indexes: { slug: { unique: true }, category: { type: 'string' } }
        } })
        assert.equal(array.success, true, array.error?.join('; '))
        const created = await create(tree, [
            { uuid: 'binary-unique-owner', slug: 'taken', category: 'ok' },
            { uuid: 'binary-schema-target', slug: 'available', category: 'ok' }
        ])
        assert.equal(created.success, true, created.error?.join('; '))
        await waitForIndex(tree)
        const typeFailure = await update(tree, { uuid: 'binary-schema-target', category: 42,
            src: { $binary: 0 }, $binary: [Uint8Array.from([31])] })
        assert.equal(typeFailure.success, false)
        assert.match(typeFailure.error.join('; '), /category must be of type string/)
        assert.equal((await tree.leaves.get('binary-schema-target')).category, 'ok')
        const uniqueFailure = await update(tree, { uuid: 'binary-schema-target', slug: 'taken',
            src: { $binary: 0 }, $binary: [Uint8Array.from([32])] })
        assert.equal(uniqueFailure.success, false)
        assert.match(uniqueFailure.error.join('; '), /slug must be unique/)
        assert.equal((await tree.leaves.get('binary-schema-target')).slug, 'available')
        assert.equal(persistence.events.filter(event => event.operation === 'write').length, 2,
            'both authorized resources are accepted before their ordinary validation failures')
    } finally { await tree.close(); await persistence.idle() }
})

test('unique validation observes a conflicting update completed during resource acceptance', async () => {
    const disk = new MemoryDisk()
    let delay = false
    let entered
    let release
    const writeStarted = new Promise(resolve => { entered = resolve })
    const gate = new Promise(resolve => { release = resolve })
    const persistence = observe(disk, async request => {
        if (delay && request.kind === 'binary' && request.operation === 'write') {
            entered()
            await gate
        }
    })
    const tree = await createTestTree({ persistence })
    try {
        const array = await tree.execute({ ...scope, execute: 'array.create', array: {
            name: scope.array, indexes: { slug: { unique: true } }
        } })
        assert.equal(array.success, true, array.error?.join('; '))
        await create(tree, [
            { uuid: 'binary-unique-during-a', slug: 'a' },
            { uuid: 'binary-unique-during-b', slug: 'b' }
        ])
        await waitForIndex(tree)
        delay = true
        const incoming = update(tree, { uuid: 'binary-unique-during-b', slug: 'taken',
            src: { $binary: 0 }, $binary: [Uint8Array.from([41])] })
        await writeStarted
        const concurrent = await update(tree, { uuid: 'binary-unique-during-a', slug: 'taken' })
        assert.equal(concurrent.success, true, concurrent.error?.join('; '))
        await waitForIndex(tree)
        release()
        const result = await incoming
        assert.equal(result.success, false)
        assert.match(result.error.join('; '), /slug must be unique/)
        assert.equal((await tree.leaves.get('binary-unique-during-b')).slug, 'b')
        assert.equal(Object.hasOwn(await tree.leaves.get('binary-unique-during-b'), 'src'), false)
        assert.equal(persistence.events.filter(event => event.operation === 'write').length, 1,
            'the accepted resource remains unreferenced after existing unique validation rejects the update')
    } finally { release(); await tree.close(); await persistence.idle() }
})

test('delayed binary update reconciles stale assignments against current Leaf state', async () => {
    const disk = new MemoryDisk()
    let entered
    let release
    let delay = false
    const writeStarted = new Promise(resolve => { entered = resolve })
    const gate = new Promise(resolve => { release = resolve })
    const persistence = observe(disk, async request => {
        if (delay && request.kind === 'binary' && request.operation === 'write') {
            entered()
            await gate
        }
    })
    const tree = await createTestTree({ persistence })
    try {
        const created = await create(tree, { uuid: 'binary-stale-current', src: { $binary: 0 }, $binary: [Uint8Array.from([1])] })
        assert.equal(created.success, true, created.error?.join('; '))
        const touched = await update(tree, { uuid: 'binary-stale-current', title: 'timestamp established' })
        assert.equal(touched.success, true, touched.error?.join('; '))
        const current = await tree.leaves.get('binary-stale-current')
        const oldTimestamp = current.updated?.on - 1
        assert.ok(Number.isFinite(oldTimestamp))
        delay = true
        const incoming = update(tree, { uuid: 'binary-stale-current', updated: { on: oldTimestamp },
            src: { $binary: 0 }, $binary: [Uint8Array.from([2])] })
        await writeStarted
        const unset = await update(tree, { uuid: 'binary-stale-current', $update: { $unset: { src: true } } })
        assert.equal(unset.success, true, unset.error?.join('; '))
        release()
        const result = await incoming
        assert.equal(result.success, true, result.error?.join('; '))
        const resident = await tree.leaves.get('binary-stale-current')
        assert.equal(typeof resident.src.$binary, 'string')
        const accepted = persistence.events.findLast(event => event.operation === 'write')
        assert.equal(resident.src.$binary, accepted.uuid)
    } finally { release(); await tree.close(); await persistence.idle() }
})

test('overlapping binary replacements apply through the existing update lifecycle', async () => {
    const disk = new MemoryDisk()
    const gates = []
    const started = []
    const persistence = observe(disk, async request => {
        if (request.kind !== 'binary' || request.operation !== 'write') return
        let release
        let enter
        const gate = new Promise(resolve => { release = resolve })
        const entered = new Promise(resolve => { enter = resolve })
        gates.push(release)
        started.push(enter)
        enter()
        await gate
    })
    const tree = await createTestTree({ persistence })
    try {
        await create(tree, { uuid: 'binary-overlap', title: 'before' })
        const first = update(tree, { uuid: 'binary-overlap', src: { $binary: 0 }, $binary: [Uint8Array.from([1])] })
        while (started.length < 1) await new Promise(resolve => setImmediate(resolve))
        const second = update(tree, { uuid: 'binary-overlap', src: { $binary: 0 }, $binary: [Uint8Array.from([2])] })
        while (started.length < 2) await new Promise(resolve => setImmediate(resolve))
        gates[1]()
        const secondResult = await second
        assert.equal(secondResult.success, true, secondResult.error?.join('; '))
        gates[0]()
        const firstResult = await first
        assert.equal(firstResult.success, true, firstResult.error?.join('; '))
        const resident = await tree.leaves.get('binary-overlap')
        assert.equal(resident.src.$binary, firstResult.object[0].src.$binary)
        assert.deepEqual([...bytes(await resourceBytes(disk, resident.src.$binary))], [1])
        assert.equal(persistence.events.filter(event => event.operation === 'write').length, 2)
    } finally { for (const release of gates) release(); await tree.close(); await persistence.idle() }
})

test('delayed binary updates apply non-idempotent operators once to current resident values', async () => {
    const disk = new MemoryDisk()
    let delay = false
    let entered
    let release
    const writeStarted = new Promise(resolve => { entered = resolve })
    const gate = new Promise(resolve => { release = resolve })
    const persistence = observe(disk, async request => {
        if (delay && request.kind === 'binary' && request.operation === 'write') {
            entered()
            await gate
        }
    })
    const tree = await createTestTree({ persistence })
    try {
        await create(tree, { uuid: 'binary-operator-current', count: 0 })
        delay = true
        const incoming = update(tree, { uuid: 'binary-operator-current', $update: {
            $inc: { count: 3 }, $set: { src: { $binary: 0 } }
        }, $binary: [Uint8Array.from([6])] })
        await writeStarted
        const concurrent = await update(tree, { uuid: 'binary-operator-current', $update: { $inc: { count: 5 } } })
        assert.equal(concurrent.success, true, concurrent.error?.join('; '))
        release()
        const result = await incoming
        assert.equal(result.success, true, result.error?.join('; '))
        assert.equal((await tree.leaves.get('binary-operator-current')).count, 8)
    } finally { release(); await tree.close(); await persistence.idle() }
})

test('delayed updates use live Leaf identity and do not resurrect a deleted target', async () => {
    const disk = new MemoryDisk()
    let entered
    let release
    let delay = false
    const writeStarted = new Promise(resolve => { entered = resolve })
    const gate = new Promise(resolve => { release = resolve })
    const persistence = observe(disk, async request => {
        if (delay && request.kind === 'binary' && request.operation === 'write') {
            entered()
            await gate
        }
    })
    const tree = await createTestTree({ persistence })
    try {
        await create(tree, { uuid: 'binary-delete-during-accept', title: 'before' })
        delay = true
        const incoming = update(tree, { uuid: 'binary-delete-during-accept', title: 'after',
            src: { $binary: 0 }, $binary: [Uint8Array.from([3])] })
        await writeStarted
        const deleted = await tree.execute({ ...scope, execute: 'object.delete', object: { uuid: 'binary-delete-during-accept' } })
        assert.equal(deleted.success, true, deleted.error?.join('; '))
        release()
        const result = await incoming
        assert.equal(result.success, false)
        assert.match(result.error.join('; '), /Leaf not found/)
        const read = await tree.execute({ ...scope, execute: 'object.read', object: { uuid: 'binary-delete-during-accept' } })
        assert.equal(read.object.length, 0)
        assert.equal(persistence.events.filter(event => event.operation === 'write').length, 1,
            'the accepted resource can be orphaned while the deleted target stays absent')
    } finally { release(); await tree.close(); await persistence.idle() }
})

test('binary updates persist through drain and cold restart', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-binary-update-'))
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
    await create(tree, { uuid: 'binary-update-restart', title: 'before', src: { $binary: 0 }, $binary: [Uint8Array.from([1])] })
    const result = await update(tree, { uuid: 'binary-update-restart', title: 'after',
        src: { $binary: 0 }, $binary: [Uint8Array.from([9, 0, 8, 7]).subarray(1, 4)] })
    assert.equal(result.success, true, result.error?.join('; '))
    assert.equal(typeof result.object[0].src.$binary, 'string')
    const id = result.object[0].src.$binary
    await create(tree, { uuid: 'binary-update-restart-global', group: 'global', title: 'before' })
    await waitForIndex(tree)
    const global = await update(tree, {}, { filter: { query: { group: 'global' }, limit: 0 },
        $update: { $set: { src: { $binary: 0 } }, $binary: [Uint8Array.from([6, 5, 4])] } })
    assert.equal(global.success, true, global.error?.join('; '))
    assert.equal(typeof global.object[0].src.$binary, 'string')
    const globalId = global.object[0].src.$binary
    const pendingRead = await tree.execute({ ...scope, execute: 'object.read', object: { uuid: 'binary-update-restart' } })
    assert.equal(pendingRead.success, true, pendingRead.error?.join('; '))
    assert.deepEqual([...pendingRead.object[0].$binary[0]], [0, 8, 7])
    await waitForIndex(tree)
    await persistence.idle()
    const materialized = await tree.execute({ ...scope, execute: 'object.read', object: { uuid: 'binary-update-restart' } })
    assert.deepEqual([...materialized.object[0].$binary[0]], [0, 8, 7])
    await tree.close()
    reopened = await init({ directory, onError: error => { throw error } })
    restartedTree = await createTestTree({ persistence: reopened })
    const recovered = await restartedTree.execute({ ...scope, execute: 'object.read', object: { uuid: 'binary-update-restart' } })
    assert.equal(recovered.success, true, recovered.error?.join('; '))
    assert.deepEqual([...recovered.object[0].$binary[0]], [0, 8, 7])
    const recoveredGlobal = await restartedTree.execute({ ...scope, execute: 'object.read', object: { uuid: 'binary-update-restart-global' } })
    assert.equal(recoveredGlobal.success, true, recoveredGlobal.error?.join('; '))
    assert.deepEqual([...recoveredGlobal.object[0].$binary[0]], [6, 5, 4])
    assert.equal(typeof id, 'string')
    assert.equal(typeof globalId, 'string')
    assert.deepEqual(await readFile(join(directory, persistencePath(address(id)))), Buffer.from([0, 8, 7]))
    assert.deepEqual(await readFile(join(directory, persistencePath(address(globalId)))), Buffer.from([6, 5, 4]))
})
