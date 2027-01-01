import test from 'node:test'
import assert from 'node:assert/strict'
import { createOrganization, createTestTree } from '../test-support/tree.mjs'
import { MemoryDisk } from '../test-support/memory-disk.mjs'
import { waitForIndex } from './benchmarks/shared/wait-for-index.mjs'
import { decodeSegments, encodeSegments } from '@cocreate/coson'
import { Trees } from '../src/server/trees/index.js'
import { defaultConfiguration } from '../src/server/configuration.js'

const route = array => ({ organizationId: 'standalone', storage: 'test', database: 'app', array })
const binaryReads = events => events.filter(event => event.kind === 'binary' && event.operation === 'read')

function observe(disk) {
    const events = []
    return {
        events,
        async execute(request) {
            if (request.kind === 'binary') events.push({ kind: 'binary', operation: request.operation,
                organizationId: request.organizationId, seeds: request.seeds, uuid: request.uuid })
            return disk.execute(request)
        },
        idle: () => disk.idle()
    }
}

async function create(tree, array, object) {
    const response = await tree.execute({ ...route(array), execute: 'object.create', object })
    assert.equal(response.success, true, response.error?.join('; '))
    await waitForIndex(tree)
    return response.object
}

test('final read projection hydrates only selected references and preserves CoSON response bytes', async () => {
    const disk = new MemoryDisk()
    const persistence = observe(disk)
    const tree = await createTestTree({ persistence })
    try {
        const values = [Uint8Array.from([1, 2]), Uint8Array.from([3, 4]), new Uint8Array(0)]
        const [leaf] = await create(tree, 'read-projection', { uuid: 'read-projection-leaf', name: 'doc',
            preview: { $binary: 0 }, source: { $binary: 1 }, repeated: [{ src: { $binary: 1 } }], empty: { $binary: 2 },
            $binary: values })
        const resident = await tree.leaves.get(leaf.uuid)
        const refs = [resident.preview.$binary, resident.source.$binary, resident.empty.$binary]
        const full = await tree.execute({ ...route('read-projection'), execute: 'object.read', object: { uuid: leaf.uuid } })
        assert.equal(full.success, true, full.error?.join('; '))
        assert.deepEqual(full.object[0].$binary.map(value => [...value]), [[1, 2], [3, 4], []])
        assert.equal(full.object[0].repeated[0].src.$binary, 1)
        const fullRoundTrip = decodeSegments(encodeSegments({ ...full, execute: 'db.object.read' }, { operators: false }),
            { operators: false })
        assert.deepEqual(fullRoundTrip.object[0].$binary.map(value => [...value]), [[1, 2], [3, 4], []])
        assert.equal(fullRoundTrip.object[0].repeated[0].src.$binary, 1)
        const indexed = await tree.execute({ ...route('read-projection'), execute: 'object.read', filter: {
            query: { name: 'doc' }, limit: 1
        } })
        assert.equal(indexed.success, true, indexed.error?.join('; '))
        assert.deepEqual(indexed.object[0].$binary.map(value => [...value]), [[1, 2], [3, 4], []])
        const beforeProjection = binaryReads(persistence.events).length
        const projected = await tree.execute({ ...route('read-projection'), execute: 'object.read', object: { uuid: leaf.uuid },
            filter: { key: { name: 1, preview: 1, repeated: 1 }, limit: 0 } })
        assert.equal(projected.success, true, projected.error?.join('; '))
        assert.deepEqual(Object.keys(projected.object[0]).sort(), ['$binary', 'name', 'preview', 'repeated'])
        assert.equal(projected.object[0].preview.$binary, 0)
        assert.equal(projected.object[0].repeated[0].src.$binary, 1)
        assert.deepEqual(projected.object[0].$binary.map(value => [...value]), [[1, 2], [3, 4]])
        assert.deepEqual(binaryReads(persistence.events).slice(beforeProjection).map(event => event.uuid), refs.slice(0, 2))
        assert.equal(Object.hasOwn(resident, '$binary'), false)
        assert.deepEqual([resident.preview.$binary, resident.source.$binary, resident.empty.$binary], refs)
        assert.equal(persistence.events.filter(event => event.kind === 'binary' && event.operation === 'write').length, 3)

        const beforeMetadata = binaryReads(persistence.events).length
        const metadata = await tree.execute({ ...route('read-projection'), execute: 'object.read', object: { uuid: leaf.uuid },
            filter: { key: { name: 1 }, limit: 0 } })
        assert.deepEqual(metadata.object, [{ name: 'doc' }])
        assert.equal(binaryReads(persistence.events).length, beforeMetadata)

        const beforeNonIndexed = binaryReads(persistence.events).length
        const nonIndexed = await tree.execute({ ...route('read-projection'), execute: 'object.read', filter: {
            search: { value: 'doc', operator: 'or' }, limit: 1
        } })
        assert.equal(nonIndexed.success, true, nonIndexed.error?.join('; '))
        assert.equal(nonIndexed.object[0].uuid, leaf.uuid)
        assert.deepEqual(nonIndexed.object[0].$binary.map(value => [...value]), [[1, 2], [3, 4], []])
        assert.ok(binaryReads(persistence.events).length > beforeNonIndexed)

        const response = decodeSegments(encodeSegments({ ...projected, execute: 'db.object.read' }, { operators: false }), { operators: false })
        assert.equal(response.object[0].preview.$binary, 0)
        assert.equal(response.object[0].repeated[0].src.$binary, 1)
        assert.deepEqual(response.object[0].$binary.map(value => [...value]), [[1, 2], [3, 4]])
    } finally { await tree.close(); await persistence.idle() }
})

test('multi-array sorting and pagination retain each selected Leaf owning scope', async () => {
    const disk = new MemoryDisk()
    const persistence = observe(disk)
    const tree = await createTestTree({ persistence })
    try {
        await create(tree, 'read-owner-a', { uuid: 'read-owner-a-leaf', rank: 1,
            src: { $binary: 0 }, $binary: [Uint8Array.from([11])] })
        await create(tree, 'read-owner-b', { uuid: 'read-owner-b-excluded', rank: 2,
            src: { $binary: 0 }, $binary: [Uint8Array.from([22])] })
        const [last] = await create(tree, 'read-owner-b', { uuid: 'read-owner-b-leaf', rank: 3,
            src: { $binary: 0 }, $binary: [Uint8Array.from([33])] })
        const before = binaryReads(persistence.events).length
        const result = await tree.execute({ organizationId: 'standalone', storage: 'test', database: 'app',
            execute: 'object.read', filter: { query: {}, sort: [{ key: 'rank', direction: 'desc' }], index: 0, limit: 1 } })
        assert.equal(result.success, true, result.error?.join('; '))
        assert.deepEqual(result.object.map(value => value.uuid), [last.uuid])
        assert.deepEqual([...result.object[0].$binary[0]], [33])
        const reads = binaryReads(persistence.events).slice(before)
        assert.equal(reads.length, 1)
        assert.deepEqual(reads[0].seeds, { storage: 'test', database: 'app', array: 'read-owner-b' })
    } finally { await tree.close(); await persistence.idle() }
})

test('evaluation cannot introduce a persistent reference outside its selected Leaf', async () => {
    const disk = new MemoryDisk()
    const persistence = observe(disk)
    const tree = await createTestTree({ persistence })
    try {
        const [leaf] = await create(tree, 'read-evaluation', { uuid: 'read-evaluation-leaf', src: { $binary: 0 },
            $binary: [Uint8Array.from([7])] })
        const resident = await tree.leaves.get(leaf.uuid)
        const persistentId = resident.src.$binary
        const response = await tree.execute({ ...route('read-evaluation'), execute: 'object.read', object: { uuid: leaf.uuid },
            injected: { $binary: 'unowned-resource' }, filter: { evaluate: '$payload.accept', limit: 0 }, accept: true })
        assert.equal(response.success, true, response.error?.join('; '))
        assert.equal(response.object[0].src.$binary, 0)
        assert.deepEqual([...response.object[0].$binary[0]], [7])
        const count = binaryReads(persistence.events).length

        // resolveValues can only supply a value if the stored path asks it to;
        // this stored expression resolves to the caller's injected marker.
        const second = await create(tree, 'read-evaluation', { uuid: 'read-evaluation-injected',
            src: { $evaluate: '$payload.injected' } })
        assert.equal(second[0].uuid, 'read-evaluation-injected')
        const rejected = await tree.execute({ ...route('read-evaluation'), execute: 'object.read',
            object: { uuid: 'read-evaluation-injected' }, injected: { $binary: 'unowned-resource' },
            filter: { evaluate: '$payload.accept', limit: 0 }, accept: true })
        assert.equal(rejected.success, false)
        assert.match(rejected.error.join('; '), /unauthorized binary reference/)
        assert.equal(binaryReads(persistence.events).length, count)
        assert.equal(resident.src.$binary, persistentId)
        assert.equal(Object.hasOwn(resident, '$binary'), false)
    } finally { await tree.close(); await persistence.idle() }
})

test('resource read failures reject the complete request without mutating resident Leaves', async () => {
    const disk = new MemoryDisk()
    let fail = false
    const events = []
    const persistence = {
        async execute(request) {
            if (request.kind === 'binary' && request.operation === 'read') {
                events.push(request.uuid)
                if (fail) throw new Error('read unavailable')
            }
            return disk.execute(request)
        },
        idle: () => disk.idle()
    }
    const tree = await createTestTree({ persistence })
    try {
        const [leaf] = await create(tree, 'read-failure', { uuid: 'read-failure-leaf', src: { $binary: 0 },
            $binary: [Uint8Array.from([9])] })
        const resident = await tree.leaves.get(leaf.uuid)
        const persistentId = resident.src.$binary
        fail = true
        const response = await tree.execute({ ...route('read-failure'), execute: 'object.read', object: { uuid: leaf.uuid } })
        assert.equal(response.success, false)
        assert.match(response.error.join('; '), /read unavailable/)
        assert.equal(resident.src.$binary, persistentId)
        assert.equal(Object.hasOwn(resident, '$binary'), false)
        assert.deepEqual(events, [persistentId])
    } finally { await tree.close(); await persistence.idle() }
})

test('ordinary and mixed read arrays retain fast-path and object-local binary collections', async () => {
    const disk = new MemoryDisk()
    const persistence = observe(disk)
    const tree = await createTestTree({ persistence })
    try {
        const created = await create(tree, 'read-mixed', [
            { uuid: 'read-mixed-plain', label: 'plain' },
            { uuid: 'read-mixed-binary', label: 'binary', src: { $binary: 0 }, $binary: [Uint8Array.from([4, 5])] }
        ])
        const before = binaryReads(persistence.events).length
        const result = await tree.execute({ ...route('read-mixed'), execute: 'object.read', filter: { limit: 0 } })
        assert.equal(result.success, true, result.error?.join('; '))
        assert.deepEqual(result.object.map(value => value.uuid).sort(), created.map(value => value.uuid).sort())
        const binaryObject = result.object.find(value => value.uuid === 'read-mixed-binary')
        const plainObject = result.object.find(value => value.uuid === 'read-mixed-plain')
        assert.equal(Object.hasOwn(plainObject, '$binary'), false)
        assert.deepEqual([...binaryObject.$binary[0]], [4, 5])
        const roundTrip = decodeSegments(encodeSegments({ ...result, execute: 'db.object.read' }, { operators: false }),
            { operators: false })
        assert.equal(Object.hasOwn(roundTrip.object.find(value => value.uuid === 'read-mixed-plain'), '$binary'), false)
        assert.deepEqual([...roundTrip.object.find(value => value.uuid === 'read-mixed-binary').$binary[0]], [4, 5])
        assert.equal(binaryReads(persistence.events).length, before + 1)
        const plain = await tree.execute({ ...route('read-mixed'), execute: 'object.read', object: { uuid: 'read-mixed-plain' } })
        assert.equal(plain.success, true, plain.error?.join('; '))
        assert.equal(Object.hasOwn(plain.object[0], '$binary'), false)
        assert.equal(binaryReads(persistence.events).length, before + 1)
    } finally { await tree.close(); await persistence.idle() }
})

test('a later object resource failure rejects the whole selected response', async () => {
    const disk = new MemoryDisk()
    let failing
    const reads = []
    const persistence = {
        async execute(request) {
            if (request.kind === 'binary' && request.operation === 'read') {
                reads.push(request.uuid)
                if (request.uuid === failing) throw new Error('later read unavailable')
            }
            return disk.execute(request)
        },
        idle: () => disk.idle()
    }
    const tree = await createTestTree({ persistence })
    try {
        const created = await create(tree, 'read-batch-failure', [
            { uuid: 'read-batch-first', src: { $binary: 0 }, $binary: [Uint8Array.from([1])] },
            { uuid: 'read-batch-second', src: { $binary: 0 }, $binary: [Uint8Array.from([2])] }
        ])
        const second = await tree.leaves.get(created[1].uuid)
        failing = second.src.$binary
        const response = await tree.execute({ ...route('read-batch-failure'), execute: 'object.read', filter: { limit: 0 } })
        assert.equal(response.success, false)
        assert.match(response.error.join('; '), /later read unavailable/)
        assert.equal(Object.hasOwn(response, 'object'), false)
        assert.equal(reads.length, 2)
    } finally { await tree.close(); await persistence.idle() }
})

test('final selection and projection hydrate only returned resources across owning arrays', async () => {
    const disk = new MemoryDisk()
    const persistence = observe(disk)
    const tree = await createTestTree({ persistence })
    try {
        const [sameA] = await create(tree, 'read-collision-a', {
            uuid: 'read-collision-leaf', rank: 2, team: 'red', storage: 'misleading', database: 'other', array: 'fake',
            src: { $binary: 0 }, items: [{ src: { $binary: 0 } }, { src: { $binary: 1 } }, { src: { $binary: 2 } }],
            ordinary: { binary: 'application-value' }, note: 'text mentioning {"$binary":"not-a-reference"}',
            $binary: [Uint8Array.from([11]), Uint8Array.from([12]), Uint8Array.from([13])]
        })
        const [sameB] = await create(tree, 'read-collision-b', {
            uuid: 'read-collision-leaf', rank: 1, team: 'blue', src: { $binary: 0 },
            $binary: [Uint8Array.from([21])]
        })
        const residentA = await tree.leaves.get(sameA.uuid)
        const ownerA = { storage: 'test', database: 'app', array: 'read-collision-a' }
        const ownerB = { storage: 'test', database: 'app', array: 'read-collision-b' }

        // Group selection, sort, and pagination retain the correct owner despite
        // identical Leaf UUIDs and misleading application-level address fields.
        let before = binaryReads(persistence.events).length
        const grouped = await tree.execute({ organizationId: 'standalone', storage: 'test', database: 'app',
            execute: 'object.read', filter: { query: {}, sort: [{ key: 'rank', direction: 'asc' }],
                group: [{ key: 'team', limit: 1 }], startingIndex: 1, limit: 1 } })
        assert.equal(grouped.success, true, grouped.error?.join('; '))
        assert.deepEqual(grouped.object.map(value => value.uuid), [sameA.uuid])
        assert.deepEqual([...grouped.object[0].$binary[0]], [11])
        assert.deepEqual(binaryReads(persistence.events).slice(before).map(event => event.seeds),
            [ownerA, ownerA, ownerA])
        assert.equal(Object.hasOwn(grouped.object[0], 'owner'), false)

        before = binaryReads(persistence.events).length
        const rejectedByResidual = await tree.execute({ ...route('read-collision-a'), execute: 'object.read',
            filter: { search: { value: 'not-present', operator: 'or' }, limit: 0 } })
        assert.equal(rejectedByResidual.success, true, rejectedByResidual.error?.join('; '))
        assert.deepEqual(rejectedByResidual.object, [])
        assert.equal(binaryReads(persistence.events).length, before)

        // A nested array slice is applied before projection and hydration; the
        // repeated surviving resource is read once while omitted resources stay cold.
        before = binaryReads(persistence.events).length
        const sliced = await tree.execute({ ...route('read-collision-a'), execute: 'object.read',
            object: { uuid: sameA.uuid }, filter: { query: { items: { $slice: [0, 1] } },
                key: { uuid: 1, src: 1, items: 1, ordinary: 1, note: 1 }, limit: 0 } })
        assert.equal(sliced.success, true, sliced.error?.join('; '))
        assert.deepEqual(sliced.object[0].items, [{ src: { $binary: 0 } }])
        assert.deepEqual(sliced.object[0].$binary.map(value => [...value]), [[11]])
        assert.deepEqual(binaryReads(persistence.events).slice(before).map(event => event.uuid),
            [residentA.src.$binary])
        assert.equal(sliced.object[0].ordinary.binary, 'application-value')
        assert.equal(sliced.object[0].note, 'text mentioning {"$binary":"not-a-reference"}')

        // Exclusion projection removes every binary reference and causes no read.
        before = binaryReads(persistence.events).length
        const excluded = await tree.execute({ ...route('read-collision-a'), execute: 'object.read',
            object: { uuid: sameA.uuid }, filter: { key: { src: 0, items: 0 }, limit: 0 } })
        assert.equal(excluded.success, true, excluded.error?.join('; '))
        assert.equal(Object.hasOwn(excluded.object[0], '$binary'), false)
        assert.equal(binaryReads(persistence.events).length, before)

        before = binaryReads(persistence.events).length
        const empty = await tree.execute({ ...route('read-collision-a'), execute: 'object.read',
            filter: { query: { uuid: 'read-collision-missing' }, limit: 0 } })
        assert.equal(empty.success, true, empty.error?.join('; '))
        assert.deepEqual(empty.object, [])
        assert.equal(binaryReads(persistence.events).length, before)

        // Identical resource UUIDs are addressed independently by organization
        // and array using trusted ownership, never response object properties.
        const bRead = await tree.execute({ ...route('read-collision-b'), execute: 'object.read',
            object: { uuid: sameB.uuid } })
        assert.equal(bRead.success, true, bRead.error?.join('; '))
        assert.deepEqual([...bRead.object[0].$binary[0]], [21])
        assert.deepEqual(binaryReads(persistence.events).at(-1).seeds, ownerB)
        assert.deepEqual([sameA.storage, sameA.database, sameA.array], ['misleading', 'other', 'fake'])
    } finally { await tree.close(); await persistence.idle() }
})

test('evaluation cannot borrow a resource owned by another Leaf in the same array', async () => {
    const disk = new MemoryDisk()
    const persistence = observe(disk)
    const tree = await createTestTree({ persistence })
    try {
        const [owner] = await create(tree, 'read-evaluation-owner', { uuid: 'read-eval-owner',
            src: { $binary: 0 }, $binary: [Uint8Array.from([31])] })
        const ownerLeaf = await tree.leaves.get(owner.uuid)
        const resource = ownerLeaf.src.$binary
        const [foreign] = await create(tree, 'read-evaluation-owner', { uuid: 'read-eval-foreign',
            src: { $evaluate: '$payload.injected' } })
        const before = binaryReads(persistence.events).length
        const response = await tree.execute({ ...route('read-evaluation-owner'), execute: 'object.read',
            object: { uuid: foreign.uuid }, injected: { $binary: resource },
            filter: { evaluate: '$payload.accept', limit: 0 }, accept: true })
        assert.equal(response.success, false)
        assert.match(response.error.join('; '), /unauthorized binary reference/)
        assert.equal(binaryReads(persistence.events).length, before)

        const selectedBoth = await tree.execute({ ...route('read-evaluation-owner'), execute: 'object.read',
            injected: { $binary: resource }, filter: { query: {}, evaluate: '$payload.accept', limit: 0 }, accept: true })
        assert.equal(selectedBoth.success, false)
        assert.match(selectedBoth.error.join('; '), /unauthorized binary reference/)
        const afterSelectedBoth = binaryReads(persistence.events).slice(before)
        assert.ok(afterSelectedBoth.length <= 1)
        assert.ok(afterSelectedBoth.every(event => event.uuid === resource))
        assert.equal(ownerLeaf.src.$binary, resource)
        assert.equal(Object.hasOwn(ownerLeaf, '$binary'), false)
    } finally { await tree.close(); await persistence.idle() }
})

test('identical Leaf UUIDs remain isolated by database and organization during hydration', async () => {
    const disk = new MemoryDisk()
    const persistence = observe(disk)
    const trees = new Trees({ persistence })
    try {
        const cases = [
            { organizationId: 'read-scope-a', database: 'app', bytes: [41] },
            { organizationId: 'read-scope-a', database: 'other', bytes: [42] },
            { organizationId: 'read-scope-b', database: 'app', bytes: [51] }
        ]
        const organizations = new Map()
        for (const value of cases) {
            let organization = organizations.get(value.organizationId)
            if (!organization) {
                organization = await createOrganization(trees, value.organizationId, defaultConfiguration())
                organizations.set(value.organizationId, organization)
            }
            const address = { organizationId: value.organizationId, storage: 'test',
                database: value.database, array: 'items' }
            const created = await organization.db.execute({ ...address, execute: 'object.create',
                object: { uuid: 'read-scope-leaf', src: { $binary: 0 }, $binary: [Uint8Array.from(value.bytes)] } })
            assert.equal(created.success, true, created.error?.join('; '))
        }

        for (const value of cases) {
            const organization = organizations.get(value.organizationId)
            const response = await organization.db.execute({ organizationId: value.organizationId, storage: 'test',
                database: value.database, array: 'items', execute: 'object.read', object: { uuid: 'read-scope-leaf' } })
            assert.equal(response.success, true, response.error?.join('; '))
            assert.deepEqual([...response.object[0].$binary[0]], value.bytes)
            assert.deepEqual(binaryReads(persistence.events).at(-1), {
                kind: 'binary', operation: 'read', organizationId: value.organizationId,
                seeds: { storage: 'test', database: value.database, array: 'items' },
                uuid: binaryReads(persistence.events).at(-1).uuid
            })
        }
        const scopes = binaryReads(persistence.events).map(event => [event.organizationId, event.seeds.database])
        assert.deepEqual(scopes, cases.map(({ organizationId, database }) => [organizationId, database]))
    } finally { await trees.close(); await persistence.idle() }
})
