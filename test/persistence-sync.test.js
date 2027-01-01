import test from 'node:test'
import assert from 'node:assert/strict'
import { reconcile, syncResources } from '../src/server/persistence/sync.js'

const resource = { organizationId: 'org', kind: 'leaf', uuid: 'item' }
const data = (on, fields = {}) => JSON.stringify({ object: { uuid: 'item', _tree: 'object', updated: { on }, ...fields } })
function assertChanges(actual, expected) {
    const parse = changes => Object.fromEntries(Object.entries(changes).map(([side, value]) => [side, JSON.parse(value)]))
    assert.deepEqual(parse(actual), parse(expected))
}
const older = '2026-01-01T00:00:00Z'
const newer = '2026-01-02T00:00:00Z'

test('sync merges unique fields and gives newer values precedence in either direction', () => {
    const a = data(older, { name: 'old', nested: { a: 1 }, array: [1] })
    const b = data(newer, { name: 'new', nested: { b: 2 }, array: [2] })
    const expected = JSON.parse(data(newer, { name: 'new', nested: { a: 1, b: 2 }, array: [2] }))
    for (const [local, external] of [[a, b], [b, a]]) {
        const result = reconcile(local, external, resource)
        assert.deepEqual(JSON.parse(result.local), expected)
        assert.deepEqual(JSON.parse(result.external), expected)
    }
})

test('sync writes only changed sides and copies missing external resources', () => {
    const a = data(older, { name: 'old' })
    const b = data(newer, { name: 'new' })
    assertChanges(reconcile(a, a, resource), {})
    assertChanges(reconcile(a, undefined, resource), { external: a })
    assertChanges(reconcile(undefined, a, resource), { local: a })
    assertChanges(reconcile(undefined, undefined, resource), {})
    assertChanges(reconcile(a, b, resource), { local: b })
    assertChanges(reconcile(b, a, resource), { external: b })
    assertChanges(reconcile(b, data(newer, { name: 'other' }), resource), { external: b })
})

test('sync reports missing timestamps with resource identity and continues', t => {
    const log = t.mock.method(console, 'error', () => {})
    const a = JSON.stringify({ object: { uuid: 'item', name: 'old' } })
    const b = data(newer, { name: 'new' })
    assertChanges(reconcile(a, b, resource), { local: b })
    assertChanges(reconcile(b, a, resource), { external: b })
    assert.equal(log.mock.callCount(), 2)
    assert.deepEqual(log.mock.calls[0].arguments[1], {
        organizationId: 'org', uuid: 'item', kind: 'leaf', local: true, external: false
    })
    const c = JSON.stringify({ object: { uuid: 'item', name: 'other' } })
    assertChanges(reconcile(a, c, resource), { external: a })
    assert.equal(log.mock.callCount(), 3)
})

test('sync traverses the union of selected local and destination resources', async () => {
    const a = data(older, { name: 'old', local: true })
    const b = data(newer, { name: 'new', remote: true })
    const remoteOnly = JSON.stringify({ object: { uuid: 'remote-only', _tree: 'object', updated: { on: newer }, name: 'remote' } })
    const localWrites = [], externalWrites = [], reads = [], discoveryReads = []
    const result = await syncResources({ organizationId: 'org' }, {
        async *list(request) {
            assert.equal(request.organizationId, 'org')
            if (request.kind === 'leaf') yield 'item'
        },
        async listExternal(request) {
            assert.equal(request.operation, 'list')
            return request.kind === 'leaf' ? ['item', 'remote-only'] : []
        },
        async execute(request) {
            assert.equal(request.localOnly, true)
            if (request.uuid === 'item') return a
        },
        async read(request) {
            if (request.kind === 'sprouts') return JSON.stringify({ seeds: { object: {} }, updated: { on: newer } })
            if (request.kind === 'sprout') return JSON.stringify({ indexes: [], updated: { on: newer } })
            if (request.kind !== 'leaf') return undefined
            if (request.structured) discoveryReads.push(request)
            else reads.push(request)
            return request.uuid === 'remote-only' ? remoteOnly : b
        },
        async write(request) { externalWrites.push(request) },
        async writeLocal(request) { localWrites.push(request) }
    })
    assert.deepEqual(result, { count: 4 })
    assert.deepEqual(reads.map(({ organizationId, kind, uuid }) => ({ organizationId, kind, uuid })), [
        resource, { ...resource, uuid: 'remote-only' }
    ])
    assert.ok(reads.every(request => request.seed === 'org/object/sprout.json' && request.seeds.storage === 'object'))
    assert.equal(discoveryReads.length, 2)
    assert.deepEqual(new Set(discoveryReads.map(({ uuid }) => uuid)), new Set(['item', 'remote-only']))
    const localLeafWrites = localWrites.filter(request => request.kind === 'leaf')
    const externalLeafWrites = externalWrites.filter(request => request.kind === 'leaf')
    assert.equal(localLeafWrites.length, 2)
    assert.equal(localLeafWrites.find(request => request.uuid === 'remote-only')?.operation, 'write')
    assert.deepEqual(JSON.parse(localLeafWrites.find(request => request.uuid === 'remote-only').data), JSON.parse(remoteOnly))
    assert.equal(externalLeafWrites.length, 1)
    assert.deepEqual(localLeafWrites.find(request => request.uuid === 'item'), externalLeafWrites[0])
    assert.equal(localLeafWrites.find(request => request.uuid === 'item').operation, 'write')
    assert.deepEqual(JSON.parse(localLeafWrites.find(request => request.uuid === 'item').data), JSON.parse(data(newer, {
        name: 'new', local: true, remote: true
    })))
})

test('sync diagnoses missing document timestamps even without reconciliation writes', t => {
    const log = t.mock.method(console, 'error', () => {})
    const a = JSON.stringify({ object: { uuid: 'item' } })
    assertChanges(reconcile(a, a, resource), {})
    assertChanges(reconcile(a, undefined, resource), { external: a })
    assert.equal(log.mock.callCount(), 2)
})

test('sync selects complete structural resources by timestamp in either direction', t => {
    const log = t.mock.method(console, 'error', () => {})
    const a = JSON.stringify({ created: { on: 100 }, length: 1, entries: [[1, ['a']]] })
    const b = JSON.stringify({ created: { on: 100 }, updated: { on: 200 }, length: 2, branches: [{ uuid: 'b' }] })
    for (const kind of ['sprouts', 'sprout', 'root', 'branch']) {
        const target = { ...resource, kind }
        assertChanges(reconcile(a, b, target), { local: b })
        assertChanges(reconcile(b, a, target), { external: b })
        assertChanges(reconcile(b, b, target), {})
        assertChanges(reconcile(a, undefined, target), { external: a })
    }
    assert.equal(log.mock.callCount(), 0)
    const missing = JSON.stringify({ length: 0 })
    assertChanges(reconcile(missing, b, { ...resource, kind: 'branch' }), { local: b })
    assert.equal(log.mock.callCount(), 1)
})

test('sync uses creation time until a valid modification timestamp exists', t => {
    const log = t.mock.method(console, 'error', () => {})
    const a = JSON.stringify({ object: { uuid: 'item', created: { on: 100 }, name: 'old' } })
    const b = JSON.stringify({ object: { uuid: 'item', created: { on: 200 }, name: 'new' } })
    assertChanges(reconcile(a, b, resource), { local: b })
    assertChanges(reconcile(b, a, resource), { external: b })
    const modified = JSON.stringify({ object: { uuid: 'item', created: { on: 100 }, updated: { on: 300 }, name: 'modified' } })
    assert.deepEqual(JSON.parse(reconcile(b, modified, resource).local), JSON.parse(modified))
    const invalid = JSON.stringify({ object: { uuid: 'item', created: { on: 200 }, updated: { on: 'invalid' }, name: 'new' } })
    assert.equal(JSON.parse(reconcile(a, invalid, resource).local).object.name, 'new')
    assert.equal(log.mock.callCount(), 0)
})
