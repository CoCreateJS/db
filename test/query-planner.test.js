import test from 'node:test'
import { boundedResults } from '../src/server/trees/query.js'
import assert from 'node:assert/strict'
import { queryData, sortData, searchData } from '@cocreate/utils'
import { createTestTree } from '../test-support/tree.mjs'
import { leafPath, MemoryDisk } from '../test-support/memory-disk.mjs'
import { persistencePath } from '../src/server/persistence/index.js'
import { waitForIndex } from './benchmarks/shared/wait-for-index.mjs'
import { treeContexts } from '../src/server/trees/tree/context.js'

const scope = { organizationId: 'standalone', storage: 'bench', database: 'app', array: 'items' }
const namedSprout = scope => persistencePath({ operation: 'read', kind: 'sprout', organizationId: scope.organizationId, seeds: scope })
async function fixture(count = 96, vector = false) {
    const persistence = new MemoryDisk()
    const tree = await createTestTree({ persistence, config: { branch: { length: 8 }, root: { length: 8 } } })
    const values = Array.from({ length: count }, (_, i) => ({
        uuid: `leaf-${String(i).padStart(4, '0')}`, rank: i, team: ['blue', 'red', 'green'][i % 3],
        score: i % 7, label: `name-${i % 11}`, active: i % 2 === 0,
        ...(i % 4 ? { optional: i % 5 === 0 ? null : i } : {}),
        mixed: [null, true, 2, '2', false, '10'][i % 6],
        profile: { city: i % 2 ? 'Lima' : 'Quito' }, tags: [i % 3, i % 2],
        ...(vector ? { embedding: [0, 0, 0] } : {})
    }))
    const response = await tree.execute({ ...scope, execute: 'object.create', object: values })
    assert.equal(response.success, true, response.error?.join('; '))
    await waitForIndex(tree)
    return { persistence, tree, values, primary: namedSprout(scope) }
}
const read = (tree, filter) => tree.execute({ ...scope, execute: 'object.read', filter })
const ids = records => records.map(record => record.uuid)
function expected(values, filter) {
    const selected = values.filter(value => queryData(value, filter.query) && searchData(value, filter.search))
    sortData(selected, [...(filter.sort ?? []), { key: 'uuid', direction: 'asc' }])
    const start = filter.startingIndex ?? filter.index ?? 0
    return selected.slice(start, filter.limit ? start + filter.limit : undefined)
}

test('index algebra and multi-field pagination agree with Utils, hot and cold', async () => {
    const { tree, values, primary } = await fixture()
    const queries = [
        { team: 'blue', score: { $gte: 2, $lt: 6 } },
        { $and: [{ rank: { $gt: 20, $gte: 15 } }, { rank: { $lte: 70, $lt: 50 } }] },
        { $or: [{ team: 'red', score: 3 }, { rank: { $lt: 5 } }] },
        { $nor: [{ score: { $lt: 3 } }, { active: false }] },
        { rank: { $lt: 15, $eq: 20 } },
        { optional: { $exists: false } }, { optional: { $eq: null } },
        { mixed: { $gte: 2, $lt: 10 } }, { mixed: { $in: [true, 2, '2'] } },
        { team: { $not: { $in: ['blue', 'red'] } } },
        { tags: { $in: [1] } }, { tags: { $all: [1, 0] } },
        { 'tags.0': { $gte: 1 } }, { 'tags[0]': 1 },
        { profile: { city: 'Lima' } }, { 'profile.city': 'Quito' },
        { team: { $includes: 're' } }, { label: { $regex: '^name-[12]$', $options: 'i' } },
        { $or: [{ tags: { $size: 2 } }, { rank: 90 }] },
        { $and: [{ team: 'blue' }, { $where() { return this.rank % 2 === 0 } }] },
        { 'optional': { $nin: [null, 5] } }, { mixed: { $type: ['number', 'null'] } },
        { '.rank': { $gte: 80 } }, { uuid: { $in: ['leaf-0001', 'leaf-0002'] } },
        {}, { $or: [] }, { $and: [] }
    ]
    try {
        for (const cold of [false, true]) for (const query of queries) {
            if (cold) await tree.harvest({ uuid: primary })
            const filter = { query, sort: [{ key: 'score', direction: 'desc' }, { key: 'label', direction: 'asc' }], index: 2, limit: 9 }
            const result = await read(tree, filter)
            assert.equal(result.success, true, result.error?.join('; '))
            assert.deepEqual(ids(result.object), ids(expected(values, filter)), `cold=${cold}; query=${JSON.stringify(query)}`)
            assert.equal(result.filter.startingIndex, 2)
            assert.equal(result.filter.index, 2 + result.object.length)
            assert.equal(result.filter.count, values.filter(value => queryData(value, query)).length)
            assert.equal(result.filter.limit, 9)
            assert.equal(tree.pendingIndexCount, 0, 'reads never queue indexing')
        }
        const all = { query: { active: true }, startingIndex: 4, index: 1, limit: 0, sort: [{ key: 'rank', direction: 'desc' }] }
        assert.deepEqual(ids((await read(tree, all)).object), ids(expected(values, all)))
    } finally { await tree.close() }
})

test('membership filters scan scalar and indexed array-element values', async () => {
    const { tree, values } = await fixture(32)
    try {
        const branch = await tree.getPrimaryBranch({ ...scope, execute: 'object.read' })
        const plan = tree.planner(branch, { tags: { $in: [1] } })
        let node = plan.expression
        while (node.nodes?.length === 1) node = node.nodes[0]
        assert.equal(node.kind, 'field')
        assert.ok(node.sources.some(source => source.key === 'tags[0]'))
        assert.ok(node.sources.some(source => source.key === 'tags[1]'))
        const result = await read(tree, { query: { tags: { $in: [1] } }, limit: 0 })
        assert.equal(result.success, true, result.error?.join('; '))
        assert.deepEqual(ids(result.object).sort(), ids(expected(values, { query: { tags: { $in: [1] } }, limit: 0 })).sort())
    } finally { await tree.close() }
})

test('field existence predicates match stored leaves across binary, nested, boolean, and cold queries', async () => {
    const persistence = new MemoryDisk()
    const tree = await createTestTree({ persistence, config: { branch: { length: 8 }, root: { length: 8 } } })
    const binary = uuid => ({ $binary: uuid })
    const values = [
        { uuid: 'exists-null', rank: 0, src: null },
        { uuid: 'exists-empty-object', rank: 1, src: {} },
        { uuid: 'exists-empty-array', rank: 2, src: [] },
        { uuid: 'exists-nested-object', rank: 3, src: { nested: 1 } },
        { uuid: 'exists-string', rank: 4, src: 'value' },
        { uuid: 'exists-binary', rank: 5, src: binary('binary-reference') },
        { uuid: 'exists-absent', rank: 6 },
        { uuid: 'exists-undefined', rank: 7, src: undefined },
        { uuid: 'exists-nested-binary', rank: 8, image: { src: binary('nested-reference'), width: 1920 } },
        { uuid: 'exists-repeated-binary', rank: 9, attachments: [
            { src: binary('repeated-reference') }, { src: binary('repeated-reference') }
        ] },
        { uuid: 'exists-empty-parent', rank: 10, image: {} },
        { uuid: 'exists-empty-array-parent', rank: 11, image: [] }
    ]
    const primary = namedSprout(scope)
    try {
        const ordinaryValues = values.filter(value => !['exists-binary', 'exists-nested-binary', 'exists-repeated-binary'].includes(value.uuid)).map(({ uuid, rank, src, image, attachments, ...rest }) => ({
            uuid, rank, ...rest,
            ...(src === undefined ? {} : src?.$binary ? {} : { src }),
            ...(image === undefined ? {} : image?.src?.$binary ? { image: { width: image.width } } : { image }),
            ...(attachments === undefined ? {} : attachments.some(item => item.src?.$binary)
                ? { attachments: attachments.map(({ src: binarySource, ...item }) => item) } : { attachments })
        }))
        const created = await tree.execute({ ...scope, execute: 'object.create', awaitIndex: true, object: ordinaryValues })
        assert.equal(created.success, true, created.error?.join('; '))
        const engine = [...tree.trees.values()].find(value => value.uuid.endsWith('/bench/app/items/sprout.json'))
        const createTrusted = treeContexts.get(engine).createLeaf
        for (const record of values.filter(value => ['exists-binary', 'exists-nested-binary', 'exists-repeated-binary'].includes(value.uuid)))
            await createTrusted('object', record)
        await waitForIndex(tree)
        await persistence.idle()

        const queries = [
            { src: { $exists: true } }, { src: { $exists: false } },
            { 'src.nested': { $exists: true } }, { 'src.nested': { $exists: false } },
            { 'image.src': { $exists: true } }, { 'image.src': { $exists: false } },
            { 'attachments[0].src': { $exists: true } }, { 'attachments[1].src': { $exists: true } },
            { rank: { $lt: 4 }, src: { $exists: true } },
            { $and: [{ rank: { $gte: 2 } }, { src: { $exists: true } }] },
            { $or: [{ src: { $exists: true } }, { rank: 6 }] },
            { $nor: [{ src: { $exists: true } }] },
            { src: { $not: { $exists: true } } },
            { $and: [{ src: { $exists: true } }, { src: { $not: { $exists: false } } }] },
            { $or: [{ rank: 3, src: { $exists: false } }, { rank: 1, src: { $exists: true } }] }
        ]
        for (const cold of [false, true]) for (const query of queries) {
            if (cold) await tree.harvest({ uuid: primary })
            const filter = { query, key: { uuid: 1 }, limit: 0 }
            const result = await read(tree, filter)
            assert.equal(result.success, true, result.error?.join('; '))
            assert.deepEqual(ids(result.object).sort(), ids(expected(values, filter)).sort(),
                `cold=${cold}; query=${JSON.stringify(query)}`)
            assert.equal(result.filter.count, values.filter(value => queryData(value, query)).length,
                `cold=${cold}; count query=${JSON.stringify(query)}`)
        }

        for (const value of [true, false]) {
            const query = { src: { $exists: value } }
            for (const record of values) {
                const direct = await tree.execute({ ...scope, execute: 'object.read', object: { uuid: record.uuid },
                    filter: { query, key: { uuid: 1 }, limit: 0 } })
                const matches = queryData(record, query)
                assert.equal(direct.success, true, direct.error?.join('; '))
                assert.equal(direct.object.length, matches ? 1 : 0, `uuid=${record.uuid}; exists=${value}`)
            }
        }

        const branch = await tree.getPrimaryBranch({ ...scope, execute: 'object.read' })
        const plan = tree.planner(branch, { rank: 3, src: { $exists: true } })
        assert.equal(plan.expression.kind, 'and')
        assert.deepEqual(plan.expression.nodes.map(node => node.kind).sort(), ['field', 'residual'])
        await tree.harvest({ uuid: primary })
        persistence.events.length = 0
        const narrowed = await read(tree, { query: { rank: 3, src: { $exists: true } }, limit: 0 })
        assert.equal(narrowed.success, true, narrowed.error?.join('; '))
        assert.deepEqual(ids(narrowed.object), ['exists-nested-object'])
        assert.equal(persistence.events.filter(event => event === 'leaf-read').length, 1,
            'indexed rank candidates narrow residual Leaf inspection')
        assert.equal(persistence.events.some(event => event.startsWith('binary-')), false,
            'existence matching never reads binary resources')

        const paged = { query: { src: { $exists: true } }, sort: [{ key: 'rank', direction: 'desc' }], index: 1, limit: 3 }
        const page = await read(tree, paged)
        assert.equal(page.success, true, page.error?.join('; '))
        assert.deepEqual(ids(page.object), ids(expected(values, paged)))
        const projected = await read(tree, { query: { src: { $exists: true } },
            sort: [{ key: 'rank', direction: 'desc' }], index: 1, limit: 2, key: { uuid: 1, rank: 1 } })
        assert.equal(projected.success, true, projected.error?.join('; '))
        assert.deepEqual(projected.object, expected(values, { query: { src: { $exists: true } },
            sort: [{ key: 'rank', direction: 'desc' }], index: 1, limit: 2 }).map(({ uuid, rank }) => ({ uuid, rank })))
        assert.equal(projected.filter.count, values.filter(value => queryData(value, { src: { $exists: true } })).length)
    } finally { await tree.close() }
})

test('mixed-type predicates use one field index and preserve Utils filtering and sorting', async () => {
    const { tree, values, primary } = await fixture(42)
    try {
        const branch = await tree.getPrimaryBranch({ ...scope, execute: 'object.read' })
        const mixedFields = branch.fields.filter(field => field.key === 'mixed')
        assert.equal(mixedFields.length, 1)
        assert.equal(Object.hasOwn(mixedFields[0], 'type'), false)

        const filters = [
            { query: { mixed: 2 } },
            { query: { mixed: '2' } },
            { query: { mixed: { $in: [null, true, 2, '2', false] } } },
            { query: { $and: [{ rank: 2 }, { mixed: 2 }] } },
            { query: { $and: [{ rank: 2 }, { mixed: { $in: [2, '2'] } }] } },
            { query: { mixed: { $gte: 2, $lt: '10' } } },
            { query: { mixed: { $type: ['number', 'null'] } } },
            { sort: [{ key: 'mixed', direction: 'asc' }] },
            { sort: [{ key: 'mixed', direction: 'desc' }] }
        ]
        for (const filter of filters) {
            await tree.harvest({ uuid: primary })
            const request = { ...filter, sort: filter.sort ?? [{ key: 'uuid', direction: 'asc' }], limit: 0 }
            const result = await read(tree, request)
            assert.equal(result.success, true, result.error?.join('; '))
            assert.deepEqual(ids(result.object), ids(expected(values, request)), JSON.stringify(filter))
        }
    } finally { await tree.close() }
})

test('geospatial residuals compose with indexes and distance sorting paginates after ordering', async () => {
    const persistence = new MemoryDisk()
    const tree = await createTestTree({ persistence, config: { branch: { length: 8 }, root: { length: 8 } } })
    const values = [
        { uuid: 'geo-origin', enabled: true, point: [0, 0] },
        { uuid: 'geo-near', enabled: true, point: [0, 1] },
        { uuid: 'geo-far', enabled: true, point: [0, 3] },
        { uuid: 'geo-disabled', enabled: false, point: [0, 0.5] },
        { uuid: 'geo-object', enabled: true, point: { latitude: 0, longitude: 0.5 } },
        { uuid: 'geo-point', enabled: true, point: { type: 'Point', coordinates: [0.25, 0] } },
        { uuid: 'geo-dateline', enabled: true, point: [179.5, 0] },
        { uuid: 'geo-pole-near', enabled: true, point: [120, 89] },
        { uuid: 'geo-invalid', enabled: true, point: [0, 91] }
    ]
    try {
        const created = await tree.execute({ ...scope, execute: 'object.create', object: values })
        assert.equal(created.success, true, created.error?.join('; '))
        await waitForIndex(tree)
        const filter = {
            query: { enabled: true, point: { $geoWithin: { $radius: { center: [0, 0], radiusKm: 250 } } } },
            sort: [{ key: 'point', near: [0, 0] }], index: 1, limit: 1
        }
        const branch = await tree.getPrimaryBranch({ ...scope, execute: 'object.read' })
        const plan = tree.planner(branch, { point: { $geoWithin: { $radius: { center: [0, 0], radiusKm: 250 } } } })
        const indexedKeys = new Set()
        const visitPlan = node => { if (node.kind === 'field') indexedKeys.add(node.key); for (const child of node.nodes ?? []) visitPlan(child) }
        visitPlan(plan.expression)
        assert.ok(indexedKeys.has('point.0'), `longitude indexes selected: ${[...indexedKeys]}`)
        assert.ok(indexedKeys.has('point.1'), `latitude indexes selected: ${[...indexedKeys]}`)
        assert.ok(indexedKeys.has('point.longitude'), `object longitude indexes selected: ${[...indexedKeys]}`)
        assert.ok(indexedKeys.has('point.latitude'), `object latitude indexes selected: ${[...indexedKeys]}`)
        const geoOnly = await read(tree, { query: { point: { $geoWithin: { $radius: { center: [0, 0], radiusKm: 250 } } } }, limit: 0 })
        assert.deepEqual(ids(geoOnly.object).sort(), ['geo-disabled', 'geo-near', 'geo-object', 'geo-origin', 'geo-point'])
        const box = await read(tree, { query: { point: { $geoWithin: { $box: [[179, -1], [-179, 1]] } } }, limit: 0 })
        assert.deepEqual(ids(box.object), ['geo-dateline'])
        const dateLine = await read(tree, { query: { point: { $geoWithin: { $radius: { center: [179, 0], radiusKm: 100 } } } }, limit: 0 })
        assert.deepEqual(ids(dateLine.object), ['geo-dateline'])
        const polar = await read(tree, { query: { point: { $geoWithin: { $radius: { center: [40, 89], radiusKm: 300 } } } }, limit: 0 })
        assert.deepEqual(ids(polar.object), ['geo-pole-near'])
        const geoRadius = { point: { $geoWithin: { $radius: { center: [0, 0], radiusKm: 100 } } } }
        const logical = await read(tree, { query: { $or: [geoRadius, { uuid: 'geo-far' }] }, limit: 0 })
        assert.deepEqual(ids(logical.object).sort(), values.filter(value => queryData(value, { $or: [geoRadius, { uuid: 'geo-far' }] })).map(value => value.uuid).sort())
        const negated = await read(tree, { query: { $nor: [geoRadius] }, limit: 0 })
        assert.deepEqual(ids(negated.object).sort(), values.filter(value => queryData(value, { $nor: [geoRadius] })).map(value => value.uuid).sort())
        const [first, second] = await Promise.all([read(tree, filter), read(tree, filter)])
        for (const result of [first, second]) {
            assert.equal(result.success, true, result.error?.join('; '))
            assert.deepEqual(ids(result.object), ['geo-point'])
            assert.equal(result.filter.count, 4)
        }
        const descending = await read(tree, { ...filter, index: 0, sort: [{ key: 'point', near: [0, 0], direction: 'desc' }] })
        assert.deepEqual(ids(descending.object), ['geo-near'])
    } finally { await tree.close() }
})

test('filter counts describe the whole match set for empty pages and bounded mutations', async () => {
    const { tree, values } = await fixture()
    const readAll = await read(tree, { limit: 1 })
    assert.equal(readAll.filter.count, values.length)
    assert.equal(readAll.object.length, 1)
    const query = { team: 'blue' }
    const count = values.filter(value => value.team === 'blue').length
    const beyond = await read(tree, { query, startingIndex: 1000, limit: 2 })
    assert.deepEqual(beyond.filter, { query, startingIndex: 1000, index: 1000, limit: 2, count })
    assert.deepEqual(beyond.object, [])
    const none = await read(tree, { query: { team: 'unknown' } })
    assert.equal(none.filter.count, 0)
    assert.equal(none.filter.limit, 50)

    const update = await tree.execute({ ...scope, execute: 'object.update', filter: { query, limit: 2 }, object: { selected: true } })
    assert.equal(update.success, true, update.error?.join('; '))
    assert.equal(update.filter.count, count)
    assert.equal(update.object.length, 2)
    await waitForIndex(tree)
    const selected = await read(tree, { query: { selected: true }, limit: 0 })
    assert.equal(selected.filter.count, 2)
})

test('cold indexed query hydrates only the requested page and never writes or reindexes', async () => {
    const { tree, persistence, values, primary } = await fixture(120)
    try {
        await tree.harvest({ uuid: primary })
        const paths = new Set(values.map(value => leafPath(value.uuid, scope)))
        const accessed = [], execute = persistence.access.bind(persistence)
        persistence.access = async request => { accessed.push(request); return execute(request) }
        const filter = { query: { rank: { $gte: 90 }, team: 'blue' }, sort: [{ key: 'score', direction: 'desc' }, { key: 'rank', direction: 'asc' }], index: 1, limit: 3 }
        const result = await read(tree, filter)
        assert.equal(result.success, true, result.error?.join('; '))
        assert.deepEqual(ids(result.object), ids(expected(values, filter)))
        assert.equal(accessed.filter(request => request.operation === 'read' && paths.has(request.path)).length, 3)
        assert.equal(accessed.some(request => request.operation === 'write' || request.operation === 'delete'), false)
        assert.equal(tree.pendingIndexCount, 0)
        const unused = tree.config.indexes.filter(route => route.seed === primary && ['profile.city', 'optional', 'tags[0]', 'mixed'].includes(route.key))
        assert.ok(unused.every(route => !accessed.some(request => request.path === `branch/${route.uuid}.json`)))
    } finally { await tree.close() }
})

test('cold UUID reads leave the queue empty; later scalar updates and deletes keep stored indexes correct', async () => {
    const { tree, persistence, primary, values } = await fixture(40)
    try {
        await tree.harvest({ uuid: primary })
        const leaf = (await tree.execute({ ...scope, execute: 'object.read', object: { uuid: values[3].uuid } })).object[0]
        assert.equal(tree.pendingIndexCount, 0)
        await leaf.setValue('rank', 500)
        await waitForIndex(tree)
        assert.equal((await read(tree, { query: { rank: 3 }, limit: 0 })).object.length, 0)
        assert.deepEqual(ids((await read(tree, { query: { rank: 500 }, limit: 0 })).object), [leaf.uuid])
        await tree.harvest({ uuid: primary })
        const update = await tree.execute({ ...scope, execute: 'object.update', object: { uuid: leaf.uuid, $update: { $set: { 'profile.city': 'Oslo' }, $unset: { optional: true }, $push: { tags: 9 } } } })
        assert.equal(update.success, true, update.error?.join('; '))
        await waitForIndex(tree)
        assert.equal((await read(tree, { query: { 'profile.city': 'Oslo' }, limit: 0 })).object.length, 1)
        assert.equal((await read(tree, { query: { 'profile.city': 'Lima', rank: 500 }, limit: 0 })).object.length, 0)
        await tree.harvest({ uuid: primary })
        const deleted = await tree.execute({ ...scope, execute: 'object.delete', object: { uuid: leaf.uuid } })
        assert.equal(deleted.success, true, deleted.error?.join('; '))
        await waitForIndex(tree)
        assert.equal((await read(tree, { query: { rank: 500 }, limit: 0 })).object.length, 0)
        assert.equal(persistence.hasLeaf(leaf.uuid), false)
    } finally { await tree.close() }
})

test('active reads protect their primary Tree, concurrent counts release independently, and errors release pins', async () => {
    const { tree, persistence, primary, values } = await fixture(32)
    await tree.execute({ ...scope, array: 'neighbor', execute: 'object.create', object: { rank: 0 } })
    await waitForIndex(tree)
    await tree.harvest({ uuid: primary })
        let release, entered
    const gate = new Promise(resolve => { release = resolve })
    const started = new Promise(resolve => { entered = resolve })
    const execute = persistence.access.bind(persistence)
    persistence.access = async request => {
        if (request.operation === 'read' && request.kind === 'leaf' && request.uuid === values[0].uuid) { entered(); await gate }
        return execute(request)
    }
    const slow = tree.execute({ ...scope, execute: 'object.read', object: { uuid: values[0].uuid } })
    try {
        await started
        // Another read can complete without clearing the first read's protection.
        const other = await tree.execute({ ...scope, execute: 'object.read', object: { uuid: values[1].uuid } })
        assert.equal(other.success, true)
        assert.deepEqual(await tree.harvest({ uuid: primary }), { count: 0 })
        assert.deepEqual(await tree.harvest({ uuid: namedSprout({ ...scope, array: 'neighbor' }) }), { count: 1 })
        release()
        assert.equal((await slow).success, true)
        const invalid = await read(tree, { query: {}, index: -1, limit: 1 })
        assert.equal(invalid.success, false)
        assert.deepEqual(await tree.harvest({ uuid: primary }), { count: 1 })
    } finally { release(); await slow; await tree.close() }
})

test('partially scoped plans retain Seed constraints and OR deduplicates before pagination', async () => {
    const { tree, values } = await fixture(12)
    try {
        await tree.execute({ ...scope, storage: 'other', execute: 'object.create', object: { rank: 0, team: 'blue' } })
        await tree.execute({ ...scope, array: 'other', execute: 'object.create', object: { rank: 0, team: 'blue' } })
        await waitForIndex(tree)
        const result = await tree.execute({ storage: scope.storage, execute: 'object.read', filter: { query: { $or: [{ team: 'blue' }, { rank: 0 }] }, limit: 0 } })
        assert.equal(result.success, true, result.error?.join('; '))
        assert.equal(result.object.length, values.filter(value => value.team === 'blue').length + 1)
        assert.equal(new Set(ids(result.object)).size, result.object.length)
    } finally { await tree.close() }
})

test('covered settled predicates are not evaluated a second time on documents', async () => {
    const { tree, values } = await fixture(12)
    const leaf = values[0]
    const descriptor = Object.getOwnPropertyDescriptor(leaf, 'team')
    Object.defineProperty(leaf, 'team', { configurable: true, enumerable: true, get() { throw Error('document predicate was evaluated again') } })
    try {
        const response = await read(tree, { query: { team: 'blue' }, key: { uuid: 1 }, limit: 0 })
        assert.equal(response.success, true, response.error?.join('; '))
        assert.ok(ids(response.object).includes(leaf.uuid))
    } finally { Object.defineProperty(leaf, 'team', descriptor); await tree.close() }
})

test('a partially consumed query stream holds its primary until the iterator closes', async () => {
    const { tree, primary } = await fixture(24)
    try {
        const branch = await tree.getPrimaryBranch({ ...scope, execute: 'object.read' })
        const stream = tree.getLeaves(tree.planner(branch, { team: 'blue' }))
        assert.equal((await stream.next()).done, false)
        assert.deepEqual(await tree.harvest({ uuid: primary }), { count: 0 })
        await stream.return()
        assert.deepEqual(await tree.harvest({ uuid: primary }), { count: 1 })
    } finally { await tree.close() }
})

test('root-only and equality scans stop at their page without restoring other columns', async () => {
    const { tree, persistence, primary, values } = await fixture(160)
    try {
        for (const query of [{}, { team: 'blue' }]) {
            await tree.harvest({ uuid: primary })
            const files = new Set(values.map(value => leafPath(value.uuid, scope)))
            const accessed = [], execute = persistence.access.bind(persistence)
            persistence.access = async request => { accessed.push(request); return execute(request) }
            const result = await read(tree, { query, index: 2, limit: 3 })
            assert.equal(result.success, true, result.error?.join('; '))
            assert.deepEqual(ids(result.object), ids(expected(values, { query, index: 2, limit: 3 })))
            assert.equal(accessed.filter(request => request.operation === 'read' && files.has(request.path)).length, 3)
            assert.equal(tree.pendingIndexCount, 0)
            persistence.access = execute
        }
    } finally { await tree.close() }
})

test('mixed types, missing values, container sorting and search follow the Filter/Utils contract', async () => {
    const { tree, primary, values } = await fixture(48)
    try {
        for (const filter of [
            { query: {}, sort: [{ key: 'mixed', direction: 'desc' }, { key: 'optional', direction: 'asc' }], limit: 12 },
            { query: { active: true }, sort: [{ key: 'tags', direction: 'desc' }, { key: 'rank', direction: 'asc' }], index: 2, limit: 7 },
            { query: { active: true }, search: { value: 'name-1', operator: 'or' }, sort: [{ key: 'rank', direction: 'desc' }], limit: 5 },
            { query: { team: 'red' }, sort: [{ key: 'profile.city', direction: 'asc' }, { key: 'rank', direction: 'desc' }], limit: 5 }
        ]) {
            await tree.harvest({ uuid: primary })
            const result = await read(tree, filter)
            assert.equal(result.success, true, result.error?.join('; '))
            assert.deepEqual(ids(result.object), ids(expected(values, filter)))
            assert.equal(tree.pendingIndexCount, 0)
        }
    } finally { await tree.close() }
})

test('filtered update and delete use ordered pages and keep old indexed values out', async () => {
    const { tree, primary, values } = await fixture(32)
    try {
        await tree.harvest({ uuid: primary })
        const filter = { query: { team: 'blue' }, sort: [{ key: 'rank', direction: 'desc' }], index: 1, limit: 2 }
        const targets = ids(expected(values, filter))
        const update = await tree.execute({ ...scope, execute: 'object.update', filter, object: { $update: { $set: { team: 'changed' }, $inc: { score: 100 } } } })
        assert.equal(update.success, true, update.error?.join('; '))
        assert.deepEqual(ids(update.object), targets)
        assert.equal(update.filter.index, 3)
        await waitForIndex(tree)
        const blue = await read(tree, { query: { team: 'blue' }, limit: 0 })
        assert.ok(blue.object.every(value => !targets.includes(value.uuid)))
        const deletion = await tree.execute({ ...scope, execute: 'object.delete', filter: { query: { team: 'changed' }, sort: [{ key: 'rank', direction: 'asc' }], limit: 1 } })
        assert.equal(deletion.success, true, deletion.error?.join('; '))
        assert.equal(deletion.object.length, 1)
        await waitForIndex(tree)
        assert.equal((await read(tree, { query: { team: 'changed' }, limit: 0 })).object.length, 1)
    } finally { await tree.close() }
})

test('empty containers remain distinct from missing fields for indexed predicates, sorting and cold mutations', async () => {
    const persistence = new MemoryDisk(), tree = await createTestTree({ persistence, config: { branch: { length: 4 }, root: { length: 4 } } })
    const values = [[], {}, undefined, null, 0, '', false].map((cell, rank) => ({ uuid: `empty-${rank}`, rank, ...(cell === undefined ? {} : { cell }) }))
    const created = await tree.execute({ ...scope, execute: 'object.create', object: values })
    assert.equal(created.success, true, created.error?.join('; '))
    await waitForIndex(tree)
    const primary = namedSprout(scope)
    try {
        for (const query of [
            { cell: { $exists: true } }, { cell: { $exists: false } }, { cell: { $gte: 0 } },
            { cell: { $lt: 1 } }, { cell: [] }, { cell: {} }, { cell: { $eq: {} } }, { cell: { $ne: null } }
        ]) {
            await tree.harvest({ uuid: primary })
            const filter = { query, sort: [{ key: 'cell', direction: 'asc' }], limit: 0 }
            const result = await read(tree, filter)
            assert.equal(result.success, true, result.error?.join('; '))
            assert.deepEqual(ids(result.object), ids(expected(values, filter)), JSON.stringify(query))
            assert.equal(tree.pendingIndexCount, 0)
        }
        await tree.harvest({ uuid: primary })
        const changed = await tree.execute({ ...scope, execute: 'object.update', object: { uuid: 'empty-0', $update: { $push: { cell: 3 } } } })
        assert.equal(changed.success, true, changed.error?.join('; '))
        await waitForIndex(tree)
        const empty = await read(tree, { query: { cell: [] }, limit: 0 })
        assert.ok(!ids(empty.object).includes('empty-0'))
        assert.deepEqual(ids((await read(tree, { query: { 'cell[0]': 3 }, limit: 0 })).object), ['empty-0'])
    } finally { await tree.close() }
})

test('filtered mutations retain their UUID selection while background indexing moves their driving values', async () => {
    const { tree, persistence, primary, values } = await fixture(40)
    try {
        await tree.harvest({ uuid: primary })
        const execute = persistence.access.bind(persistence)
        const leaves = new Set(values.map(value => leafPath(value.uuid, scope)))
        persistence.access = async request => {
            if (request.operation === 'read' && leaves.has(request.path)) await new Promise(resolve => setImmediate(resolve))
            return execute(request)
        }
        const response = await tree.execute({ ...scope, execute: 'object.update', filter: { query: { rank: { $lt: 20 } }, limit: 0 }, object: { $update: { $inc: { rank: 1000 } } } })
        assert.equal(response.success, true, response.error?.join('; '))
        assert.equal(response.object.length, 20)
        assert.equal(new Set(ids(response.object)).size, 20)
        assert.ok(response.object.every(value => value.rank >= 1000 && value.rank < 1020))
        await waitForIndex(tree)
        assert.equal((await read(tree, { query: { rank: { $lt: 20 } }, limit: 0 })).object.length, 0)
        assert.equal((await read(tree, { query: { rank: { $gte: 1000 } }, limit: 0 })).object.length, 20)
    } finally { await tree.close() }
})

test('unwrapped index cursors keep mixed-Seed scope and exact counts hot and cold', async () => {
    const persistence = new MemoryDisk()
    const tree = await createTestTree({ persistence, config: { branch: { length: 4 }, root: { length: 4 } } })
    const object = Array.from({ length: 24 }, (_, i) => ({ uuid: `scoped-${i}`, team: 'same', rank: i }))
    try {
        const created = await tree.execute({ ...scope, execute: 'object.create', object })
        assert.equal(created.success, true, created.error?.join('; '))
        const index = await tree.execute({ ...scope, execute: 'index.create', index: { uuid: 'other-root', team: 'same', rank: 99 } })
        assert.equal(index.success, true, index.error?.join('; '))
        await waitForIndex(tree)
        const primary = namedSprout(scope)
        assert.equal(index.index[0].parent, created.object[0].parent)

        for (const cold of [false, true]) {
            if (cold) assert.deepEqual(await tree.harvest({ uuid: primary }), { count: 1 })
            const query = { $and: [{ $or: [{ team: 'same' }] }] }
            const first = await read(tree, { query, limit: 3 })
            assert.equal(first.success, true, first.error?.join('; '))
            assert.equal(first.filter.count, 24)
            assert.equal(first.object.length, 3)
            assert.ok(first.object.every(row => row.uuid.startsWith('scoped-')))
            const overlap = await read(tree, {
                query: { $or: [query, { rank: { $in: [1, 2, 99] } }] }, startingIndex: 22, limit: 3
            })
            assert.equal(overlap.success, true, overlap.error?.join('; '))
            assert.equal(overlap.filter.count, 24)
            assert.equal(overlap.object.length, 2)
            assert.ok(overlap.object.every(row => row.uuid.startsWith('scoped-')))
        }
    } finally { await tree.close() }
})

test('vector predicates and metric sorting preserve Utils semantics across pages', async () => {
    const { tree, values, primary } = await fixture(24)
    try {
        for (const value of values) {
            const embedding = [value.rank, value.score, 1]
            const result = await tree.execute({ ...scope, execute: 'object.update', object: { uuid: value.uuid, embedding } })
            assert.equal(result.success, true, result.error?.join('; '))
        }
        await waitForIndex(tree)
        const center = [4, 2, 1]
        const filters = [
            { query: { active: true, embedding: { $distance: { center, metric: 'euclidean', $lte: 10 } } }, sort: [{ key: 'embedding', near: center, metric: 'euclidean' }] },
            { query: { embedding: { $similarity: { center, metric: 'dot', $gte: 10 } } }, sort: [{ key: 'embedding', near: center, metric: 'dot' }] },
            { query: { $or: [{ embedding: { $similarity: { center, $gte: 0.9 } } }, { rank: 0 }] }, sort: [{ key: 'embedding', near: center, metric: 'cosine', similarity: true }] }
        ]
        for (const cold of [false, true]) for (const input of filters) {
            if (cold) await tree.harvest({ uuid: primary })
            const filter = { ...input, index: 1, limit: 3 }
            const result = await read(tree, filter)
            assert.equal(result.success, true, result.error?.join('; '))
            assert.deepEqual(ids(result.object), ids(expected(values, filter)))
            assert.equal(result.filter.count, values.filter(value => queryData(value, filter.query)).length)
        }
    } finally { await tree.close() }
})

test('bounded vector distance uses existing numeric columns and preserves exact matches', async () => {
    const { tree, values, primary } = await fixture(48, true)
    try {
        for (const value of values) {
            const embedding = [value.rank, value.score, 1]
            const result = await tree.execute({ ...scope, execute: 'object.update', object: { uuid: value.uuid, embedding } })
            assert.equal(result.success, true, result.error?.join('; '))
        }
        await waitForIndex(tree)
        const branch = await tree.getPrimaryBranch({ ...scope, execute: 'object.read' })
        for (const metric of ['euclidean', 'manhattan', 'chebyshev', 'cosine']) {
            const center = [12, 3, 1]
            const predicate = { embedding: { $distance: { center, metric, $lte: 4 } } }
            const plan = tree.planner(branch, predicate)
            const columns = []
            const visit = node => { if (node.kind === 'field') columns.push(node.key); for (const child of node.nodes ?? []) visit(child) }
            visit(plan.expression)
            assert.equal(columns.length, metric === 'cosine' ? 0 : 3)
            for (const query of [predicate, { $or: [predicate, { rank: 47 }] }, { $nor: [predicate] }, { active: true, ...predicate }]) {
                for (const cold of [false, true]) {
                    if (cold) await tree.harvest({ uuid: primary })
                    const filter = { query, sort: [{ key: 'embedding', near: center, metric }], index: 1, limit: 5 }
                    const result = await read(tree, filter)
                    assert.equal(result.success, true, result.error?.join('; '))
                    assert.deepEqual(ids(result.object), ids(expected(values, filter)))
                    assert.equal(result.filter.count, values.filter(value => queryData(value, query)).length)
                }
            }
        }
    } finally { await tree.close() }
})

test('bounded sorted prefix agrees with full Utils sorting and retains total count', () => {
    const values = Array.from({ length: 6000 }, (_, i) => ({
        uuid: String(i).padStart(5, '0'), rank: i % 7,
        embedding: i % 17 === 0 ? null : [Math.sin(i), Math.cos(i), i % 5]
    }))
    for (const descriptor of [
        { key: 'embedding', near: [1, 2, 3], metric: 'euclidean' },
        { key: 'embedding', near: [1, 2, 3], metric: 'cosine', similarity: true },
        { key: 'embedding', near: [1, 2, 3], metric: 'dot', direction: 'asc' },
        { key: 'rank', direction: 'desc' }
    ]) {
        const sort = [descriptor, { key: 'uuid', direction: 'asc' }]
        const full = sortData([...values], sort)
        for (const capacity of [1, 10, 50, 100, 500, 2000, Infinity]) {
            const results = boundedResults(sort, capacity)
            for (const value of values) results.add(value)
            assert.equal(results.count, values.length)
            assert.deepEqual(ids(results.finish()), ids(full.slice(0, capacity)))
        }
    }
})

test('group and key apply after sorting and before and after pagination respectively', async () => {
    const { tree, primary } = await fixture()
    try {
        for (const cold of [false, true]) {
            if (cold) await tree.harvest({ uuid: primary })
            const filter = { sort: [{ key: 'rank', direction: 'asc' }],
                group: [{ key: 'team', limit: 1 }], startingIndex: 1, limit: 1,
                key: { uuid: 1, 'profile.city': 1 } }
            const result = await read(tree, filter)
            assert.equal(result.success, true, result.error?.join('; '))
            assert.deepEqual(result.object, [{ uuid: 'leaf-0001', profile: { city: 'Lima' } }])
            assert.equal(result.filter.count, 3)
            assert.equal(result.filter.index, 2)
            const full = await tree.execute({ ...scope, execute: 'object.read', object: { uuid: 'leaf-0001' } })
            assert.equal(full.object[0].team, 'red')
            assert.equal(full.object[0].rank, 1)
            const excluded = await read(tree, { query: { uuid: 'leaf-0001' }, key: { 'profile.city': 0, rank: 0 } })
            assert.equal(excluded.success, true)
            assert.equal(Object.hasOwn(excluded.object[0], 'rank'), false)
            assert.deepEqual(excluded.object[0].profile, {})
            const empty = await read(tree, { ...filter, startingIndex: 10 })
            assert.equal(empty.filter.count, 3)
            assert.deepEqual(empty.object, [])
        }
        const invalid = await read(tree, { group: { key: 'team', limit: -1 } })
        assert.equal(invalid.success, false)
    } finally { await tree.close() }
})

test('grouped queries support sequential limits and aggregate-ready projections', async () => {
    const { tree } = await fixture(96)
    try {
        const result = await read(tree, {
            query: { active: true },
            sort: [{ key: 'rank', direction: 'desc' }],
            group: [{ key: 'team', limit: 2 }, { key: 'profile.city', limit: 3 }],
            key: { team: 1, rank: 1 }, limit: 0
        })
        assert.equal(result.success, true, result.error?.join('; '))
        assert.deepEqual(result.object, [
            { team: 'red', rank: 94 }, { team: 'green', rank: 92 }, { team: 'blue', rank: 90 }
        ])
        assert.equal(result.filter.count, 3)
        assert.equal(result.object.reduce((sum, row) => sum + row.rank, 0), 276)
        const residual = await read(tree, {
            query: { $where() { return this.rank % 2 === 0 } },
            sort: [{ key: 'rank', direction: 'desc' }],
            group: { key: 'team', limit: 1 }, limit: 1, startingIndex: 1
        })
        assert.equal(residual.success, true, residual.error?.join('; '))
        assert.equal(residual.filter.count, 3)
        assert.deepEqual(ids(residual.object), ['leaf-0092'])
    } finally { await tree.close() }
})

test('settled scalar grouping hydrates only the selected page, hot and cold', async () => {
    const { tree, values, primary } = await fixture(96)
    const originalMapGet = Map.prototype.get
    try {
        for (const cold of [false, true]) {
            for (const key of ['team', 'optional', 'mixed', 'uuid']) {
                if (cold) await tree.harvest({ uuid: primary })
                const seen = new Set()
                const grouped = []
                for (const value of [...values].sort((a, b) => b.rank - a.rank)) {
                    if (seen.has(value[key])) continue
                    seen.add(value[key])
                    grouped.push(value.uuid)
                }
                let reads = 0
                const uuids = new Set(values.map(value => value.uuid))
                let tracking = true
                Map.prototype.get = function (id) {
                    const value = originalMapGet.call(this, id)
                    if (tracking && uuids.has(id) && value?.uuid === id && value?._tree === 'object') reads++
                    return value
                }
                let result
                try {
                    result = await read(tree, {
                        sort: [{ key: 'rank', direction: 'desc' }],
                        group: { key, limit: 1 }, startingIndex: 1, limit: 2,
                        key: { uuid: 1 }
                    })
                } finally {
                    tracking = false
                    Map.prototype.get = originalMapGet
                }
                assert.equal(result.success, true, result.error?.join('; '))
                assert.deepEqual(ids(result.object), grouped.slice(1, 3))
                assert.equal(result.filter.count, grouped.length)
                assert.equal(reads, result.object.length, 'hydrate only returned rows: ' + key)
            }
        }
    } finally {
        Map.prototype.get = originalMapGet
        await tree.close()
    }
})
