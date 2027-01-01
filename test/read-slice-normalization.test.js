import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeReadSliceQuery } from '../src/server/trees/query.js'
import { createTestTree } from '../test-support/tree.mjs'
import { waitForIndex } from './benchmarks/shared/wait-for-index.mjs'

test('read slice modifiers are separated from field predicates and dotted paths', () => {
    const query = {
        'payload.source': { $slice: [0, 1024], $exists: true, $ne: [] },
        status: 'ready'
    }
    const normalized = normalizeReadSliceQuery(query)
    assert.deepEqual(normalized.query, {
        'payload.source': { $exists: true, $ne: [] },
        status: 'ready'
    })
    assert.deepEqual([...normalized.slices], [['payload.source', [0, 1024]]])
    assert.deepEqual(query, {
        'payload.source': { $slice: [0, 1024], $exists: true, $ne: [] },
        status: 'ready'
    })
})

test('slice-only field conditions are removed, including under conjunctions', () => {
    const normalized = normalizeReadSliceQuery({ $and: [
        { source: { $slice: [1] } },
        { state: 'ready' }
    ] })
    assert.deepEqual(normalized.query, { $and: [{}, { state: 'ready' }] })
    assert.deepEqual([...normalized.slices], [['source', [1]]])
})

test('queries without slices retain their query object and behavior', () => {
    const query = { $or: [{ state: 'ready' }, { state: 'queued' }] }
    const normalized = normalizeReadSliceQuery(query)
    assert.equal(normalized.query, query)
    assert.equal(normalized.slices.size, 0)
})

test('equal duplicate paths collapse and conflicting or overlapping paths fail', () => {
    const duplicate = normalizeReadSliceQuery({
        'items[0]': { $slice: [0, 2] },
        'items.0': { $slice: [0, 2] }
    })
    assert.deepEqual([...duplicate.slices], [['items.0', [0, 2]]])
    assert.throws(() => normalizeReadSliceQuery({
        items: { $slice: [0, 2] },
        'items[0]': { $slice: [1, 2] }
    }), /Overlapping \$slice paths/)
    assert.throws(() => normalizeReadSliceQuery({
        items: { $slice: [0, 2] },
        'items.0': { $slice: [0, 2] }
    }), /Overlapping \$slice paths/)
    assert.throws(() => normalizeReadSliceQuery({
        items: { $slice: [0, 2] },
        'items[0]': { $slice: [0, 3] }
    }), /Overlapping \$slice paths/)
})

for (const operator of ['$or', '$nor']) {
    test(`read slice modifiers inside ${operator} branches are rejected`, () => {
        assert.throws(() => normalizeReadSliceQuery({
            [operator]: [{ source: { $slice: [0, 2] } }, { state: 'ready' }]
        }), /inside \$or or \$nor/)
    })
}

test('read slice arguments must be arrays', () => {
    assert.throws(() => normalizeReadSliceQuery({ source: { $slice: 1 } }), /arguments must be an array/)
})

test('$bytes arguments normalize defaults while preserving an omitted length', () => {
    const normalized = normalizeReadSliceQuery({ source: { $bytes: {} } })
    assert.deepEqual([...normalized.bytes], [['source', { position: 0, type: 'Uint8Array' }]])
    assert.deepEqual(normalized.query, {})

    const zero = normalizeReadSliceQuery({ source: { $bytes: { length: 0 } } })
    assert.deepEqual([...zero.bytes], [['source', { position: 0, length: 0, type: 'Uint8Array' }]])
    assert.ok(Object.hasOwn(zero.bytes.get('source'), 'length'))

    const explicit = normalizeReadSliceQuery({ source: { $bytes: {
        position: 12, length: 1024, type: 'string', encoding: 'base64'
    } } })
    assert.deepEqual([...explicit.bytes], [['source', {
        position: 12, length: 1024, type: 'string', encoding: 'base64'
    }]])
    assert.deepEqual([...normalizeReadSliceQuery({ source: { $bytes: { type: 'string' } } }).bytes],
        [['source', { position: 0, type: 'string', encoding: 'utf8' }]])
})

test('$bytes validates its object shape, arguments, output types and encodings', () => {
    for (const value of [null, 1, 'bytes', [], [0, 1]])
        assert.throws(() => normalizeReadSliceQuery({ source: { $bytes: value } }), /arguments must be an object/)

    for (const position of [-1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '0'])
        assert.throws(() => normalizeReadSliceQuery({ source: { $bytes: { position } } }), /Invalid \$bytes position/)
    for (const length of [-1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, null])
        assert.throws(() => normalizeReadSliceQuery({ source: { $bytes: { length } } }), /Invalid \$bytes length/)

    assert.deepEqual([...normalizeReadSliceQuery({ source: { $bytes: { type: 'Uint16Array' } } }).bytes],
        [['source', { position: 0, type: 'Uint16Array' }]])
    assert.throws(() => normalizeReadSliceQuery({ source: { $bytes: { encoding: 'utf8' } } }), /encoding requires string output/)
    assert.deepEqual([...normalizeReadSliceQuery({ source: { $bytes: { type: 'string', encoding: 'hex' } } }).bytes],
        [['source', { position: 0, type: 'string', encoding: 'hex' }]])
    assert.throws(() => normalizeReadSliceQuery({ source: { $bytes: { type: 'unknown' } } }), /Unsupported \$bytes output type/)
    assert.throws(() => normalizeReadSliceQuery({ source: { $bytes: { type: 'string', encoding: 'unknown' } } }), /Unsupported \$bytes string encoding/)
    assert.throws(() => normalizeReadSliceQuery({ source: { $bytes: { unknown: true } } }), /Unsupported \$bytes argument/)
})

test('$bytes supports nested canonical paths, independent modifiers and ordinary predicates', () => {
    const normalized = normalizeReadSliceQuery({
        'items[0].source': { $bytes: { position: 2 }, $exists: true },
        'items.1.preview': { $bytes: { length: 0 } },
        tags: { $slice: [0, 2] },
        state: 'ready'
    })
    assert.deepEqual([...normalized.bytes], [
        ['items.0.source', { position: 2, type: 'Uint8Array' }],
        ['items.1.preview', { position: 0, length: 0, type: 'Uint8Array' }]
    ])
    assert.deepEqual([...normalized.slices], [['tags', [0, 2]]])
    assert.deepEqual(normalized.query, {
        'items[0].source': { $exists: true }, state: 'ready'
    })

    const duplicate = normalizeReadSliceQuery({
        'items[0].source': { $bytes: { position: 4, length: 8 } },
        'items.0.source': { $bytes: { position: 4, length: 8 } }
    })
    assert.deepEqual([...duplicate.bytes], [['items.0.source', { position: 4, length: 8, type: 'Uint8Array' }]])
})

test('$bytes rejects conflicting and overlapping modifiers', () => {
    assert.throws(() => normalizeReadSliceQuery({
        $and: [
            { source: { $bytes: { position: 1 } } },
            { source: { $bytes: { position: 2 } } }
        ]
    }), /Conflicting \$bytes modifiers/)
    assert.throws(() => normalizeReadSliceQuery({
        source: { $bytes: { position: 1 } }, 'source.child': { $bytes: { position: 1 } }
    }), /Overlapping \$bytes paths/)
    assert.throws(() => normalizeReadSliceQuery({
        source: { $slice: [0, 2] }, 'source.child': { $bytes: {} }
    }), /Ambiguous \$slice and \$bytes modifiers/)
    assert.throws(() => normalizeReadSliceQuery({
        source: { $bytes: {} }, 'source.child': { $slice: [0, 2] }
    }), /Ambiguous \$slice and \$bytes modifiers/)
    assert.throws(() => normalizeReadSliceQuery({ 'nested..source': { $bytes: {} } }), /valid field path/)
    assert.throws(() => normalizeReadSliceQuery({ 'nested.__proto__.source': { $bytes: {} } }), /valid field path/)
})

for (const operator of ['$or', '$nor']) {
    test(`read $bytes modifiers inside ${operator} branches are rejected`, () => {
        assert.throws(() => normalizeReadSliceQuery({
            [operator]: [{ source: { $bytes: {} } }, { state: 'ready' }]
        }), /inside|not supported inside/)
    })
}

test('$bytes is rejected where no canonical read field can be extracted', () => {
    assert.throws(() => normalizeReadSliceQuery({ $bytes: {} }), /requires a field path/)
    assert.throws(() => normalizeReadSliceQuery({ source: { $not: { $bytes: {} } } }), /inside query operator/)
    assert.throws(() => normalizeReadSliceQuery({ source: { $elemMatch: { value: { $bytes: {} } } } }), /inside query operator/)
})

test('$bytes output conversion is accepted and preserves the request', async () => {
    const tree = await createTestTree()
    try {
        const request = {
            execute: 'object.read', organizationId: 'standalone', storage: 'test', database: 'app', array: 'items',
            filter: {
                key: { src: 1 },
                query: { state: 'ready', src: { $bytes: { position: 0, length: 1, type: 'ArrayBuffer' } } }
            }
        }
        const original = structuredClone(request)
        const response = await tree.execute(request)
        assert.equal(response.success, true, response.error?.join('; '))
        assert.deepEqual(response.object, [])
        assert.deepEqual(response.filter.query, original.filter.query)
        assert.deepEqual(response.filter.key, original.filter.key)
        assert.deepEqual(request, original)
    } finally {
        await tree.close()
    }
})

test('DB read matching receives the normalized predicate without mutating the request', async () => {
    const tree = await createTestTree()
    try {
        const created = await tree.execute({ execute: 'object.create', organizationId: 'standalone', storage: 'test', database: 'app', array: 'items', object: [
            { uuid: 'slice-normalize-match', source: [1, 2, 3], state: 'ready' },
            { uuid: 'slice-normalize-other-state', source: [4, 5], state: 'queued' },
            { uuid: 'slice-normalize-missing', state: 'ready' }
        ] })
        assert.equal(created.success, true, created.error?.join('; '))
        assert.equal(created.object.length, 3)
        await waitForIndex(tree)
        const request = {
            execute: 'object.read', organizationId: 'standalone', storage: 'test', database: 'app', array: 'items',
            filter: { query: { source: { $slice: [0, 1], $size: 3 } }, key: { source: 1 } }
        }
        const original = structuredClone(request)
        const response = await tree.execute(request)
        assert.equal(response.success, true, response.error?.join('; '))
        assert.deepEqual(response.object, [{ source: [1] }], JSON.stringify(response))
        assert.deepEqual(response.filter.query, original.filter.query)
        assert.deepEqual(response.filter.key, original.filter.key)
        assert.deepEqual(request, original)
        const stored = await tree.execute({ execute: 'object.read', organizationId: 'standalone', storage: 'test', database: 'app', array: 'items',
            object: { uuid: 'slice-normalize-match' } })
        assert.deepEqual(stored.object[0].source, [1, 2, 3])
    } finally {
        await tree.close()
    }
})

test('read slices apply to detached nested paths before key projection', async () => {
    const tree = await createTestTree()
    try {
        const created = await tree.execute({ execute: 'object.create', organizationId: 'standalone', storage: 'test', database: 'app', array: 'items',
            object: { uuid: 'slice-detached-nested', source: [1, 2, 3], nested: { text: 'abcdef', keep: true } } })
        assert.equal(created.success, true, created.error?.join('; '))
        await waitForIndex(tree)
        const request = {
            execute: 'object.read', organizationId: 'standalone', storage: 'test', database: 'app', array: 'items',
            filter: { query: { source: { $slice: [-2] }, 'nested.text': { $slice: [1, 4] } },
                key: { source: 1, 'nested.text': 1 } }
        }
        const original = structuredClone(request)
        const response = await tree.execute(request)
        assert.equal(response.success, true, response.error?.join('; '))
        assert.deepEqual(response.object, [{ source: [2, 3], nested: { text: 'bcd' } }])
        assert.deepEqual(response.filter.query, original.filter.query)
        assert.deepEqual(response.filter.key, original.filter.key)
        assert.deepEqual(request, original)

        const stored = await tree.execute({ execute: 'object.read', organizationId: 'standalone', storage: 'test', database: 'app', array: 'items',
            object: { uuid: 'slice-detached-nested' } })
        assert.deepEqual(stored.object[0].source, [1, 2, 3])
        assert.deepEqual(stored.object[0].nested, { text: 'abcdef', keep: true })
    } finally {
        await tree.close()
    }
})

test('unsupported read slice targets fail using the DB error envelope without changing the Leaf', async () => {
    const tree = await createTestTree()
    try {
        const created = await tree.execute({ execute: 'object.create', organizationId: 'standalone', storage: 'test', database: 'app', array: 'items',
            object: { uuid: 'slice-invalid-target', source: 12 } })
        assert.equal(created.success, true, created.error?.join('; '))
        const response = await tree.execute({ execute: 'object.read', organizationId: 'standalone', storage: 'test', database: 'app', array: 'items',
            object: { uuid: 'slice-invalid-target' }, filter: { query: { source: { $slice: [0, 1] } } } })
        assert.equal(response.success, false)
        assert.deepEqual(response.error, ['Invalid read $slice'])
        const stored = await tree.execute({ execute: 'object.read', organizationId: 'standalone', storage: 'test', database: 'app', array: 'items',
            object: { uuid: 'slice-invalid-target' } })
        assert.equal(stored.success, true, stored.error?.join('; '))
        assert.equal(stored.object[0].source, 12)
    } finally {
        await tree.close()
    }
})
