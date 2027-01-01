import test from 'node:test'
import assert from 'node:assert/strict'
import { binaryReferences, normalizeObjectBinaries } from '../src/server/trees/binary.js'
import { indexValues } from '../src/server/trees/tree/leaves.js'

const reference = value => ({ $binary: value })
const validate = object => {
    const normalized = normalizeObjectBinaries(object)
    const incomingBinaries = normalized === object ? false : normalized
    return { normalized, values: indexValues(object, '', undefined, incomingBinaries) }
}

test('discovers unique references in traversal order across cycles, arrays and byte views', () => {
    const repeated = reference('same-resource')
    const object = { first: { nested: reference('nested-first') }, direct: repeated,
        list: [reference('array-resource'), repeated], last: { nested: reference('nested-last') },
        bytes: new Uint8Array([1, 2, 3]) }
    object.self = object

    assert.deepEqual([...binaryReferences(object)], [
        'same-resource', 'nested-first', 'array-resource', 'nested-last'
    ])
})

test('binary reference discovery keeps rejecting enumerable accessors', () => {
    const object = { nested: {} }
    Object.defineProperty(object.nested, 'value', { enumerable: true, get() { throw new Error('getter ran') } })
    assert.throws(() => binaryReferences(object), /binary resource reads do not support accessors/)
})

test('byte views keep the existing exact single-key marker interpretation', () => {
    const emptyView = new Uint8Array()
    emptyView.$binary = 'view-marker'
    assert.deepEqual([...binaryReferences({ view: emptyView })], ['view-marker'])
})

test('validates ordinary incoming objects without changing their identity or ordinary indexes', () => {
    const object = { binary: 'ordinary property', description: 'binary[0]', nested: { binary: [1, 2, 3] } }
    const normalized = normalizeObjectBinaries(object)
    assert.equal(normalized, object)
    const values = indexValues(object, '', undefined, false)
    assert.equal(values.get('binary'), 'ordinary property')
    assert.equal(values.get('description'), 'binary[0]')
    assert.deepEqual([values.get('nested.binary[0]'), values.get('nested.binary[1]'), values.get('nested.binary[2]')], [1, 2, 3])
})

test('validates multiple normalized resources and repeated nested references without copying bytes', () => {
    const firstBytes = new Uint8Array([1, 2, 3])
    const secondBacking = new ArrayBuffer(8)
    const secondBytes = new Uint8Array(secondBacking, 2, 3)
    secondBytes.set([4, 5, 6])
    const object = {
        image: { src: reference(0) },
        attachments: [{ src: reference(1) }, { preview: reference(0) }],
        $binary: [firstBytes, secondBytes]
    }
    const { normalized, values } = validate(object)

    assert.equal(normalized.binaries.length, 2)
    assert.equal(normalized.binaries[0].data, firstBytes)
    assert.equal(normalized.binaries[1].data, secondBytes)
    assert.equal(normalized.binaries[1].data.buffer, secondBacking)
    assert.equal(object.image.src.$binary, object.attachments[1].preview.$binary)
    assert.notEqual(object.image.src.$binary, object.attachments[0].src.$binary)
    assert.equal(values.has('image.src.$binary'), false)
    assert.equal(values.has('attachments[0].src.$binary'), false)
})

test('rejects persistent references not extracted from this incoming object', () => {
    for (const id of ['missing-resource', 'other-leaf', 'other-array', 'other-database', 'other-organization', 'a'.repeat(32)]) {
        const object = { src: reference(id) }
        assert.equal(normalizeObjectBinaries(object), object)
        assert.throws(() => indexValues(object, '', undefined, false), /unauthorized persistent binary reference/)
    }
})

test('rejects numeric and malformed references without a temporary collection', () => {
    for (const id of [0, -1, 0.5, '', null, undefined, {}, []]) {
        const object = { src: reference(id) }
        assert.equal(normalizeObjectBinaries(object), object)
        assert.throws(() => indexValues(object, '', undefined, false), /invalid persistent binary reference/)
    }

    const malformed = { src: { $binary: 'resource-id', label: 'extra marker property' } }
    assert.equal(normalizeObjectBinaries(malformed), malformed)
    assert.throws(() => indexValues(malformed, '', undefined, false), /invalid persistent binary reference/)

    const nested = { metadata: { $binary: [new Uint8Array([1])] } }
    assert.equal(normalizeObjectBinaries(nested), nested)
    assert.throws(() => indexValues(nested, '', undefined, false), /invalid persistent binary reference/)

    const withRootCollection = {
        src: { $binary: 0, label: 'extra marker property' },
        $binary: [new Uint8Array([1])]
    }
    assert.throws(() => normalizeObjectBinaries(withRootCollection), /invalid object binary marker/)
})

test('rejects references added, changed, or removed after binary normalization', () => {
    const object = { src: reference(0), $binary: [new Uint8Array([1])] }
    const normalized = normalizeObjectBinaries(object)
    object.extra = reference('not-extracted')
    assert.throws(() => indexValues(object, '', undefined, normalized), /unauthorized persistent binary reference/)

    const changed = { src: reference(0), $binary: [new Uint8Array([1])] }
    const changedResult = normalizeObjectBinaries(changed)
    changed.src.$binary = 'different-resource'
    assert.throws(() => indexValues(changed, '', undefined, changedResult), /unauthorized persistent binary reference/)

    const removed = { src: reference(0), $binary: [new Uint8Array([1])] }
    const removedResult = normalizeObjectBinaries(removed)
    delete removed.src
    assert.throws(() => indexValues(removed, '', undefined, removedResult), /normalized binary reference is missing/)
})

test('keeps incoming resource authorization object-local', () => {
    const first = { src: reference(0), $binary: [new Uint8Array([1])] }
    const second = { src: reference(0), $binary: [new Uint8Array([2])] }
    const firstResult = normalizeObjectBinaries(first)
    const secondResult = normalizeObjectBinaries(second)

    assert.notEqual(first.src.$binary, second.src.$binary)
    first.src.$binary = second.src.$binary
    assert.throws(() => indexValues(first, '', undefined, firstResult), /unauthorized persistent binary reference/)
    assert.throws(() => indexValues(second, '', undefined, firstResult), /invalid incoming binary normalization/)

    const copiedReference = { src: reference(second.src.$binary) }
    assert.equal(normalizeObjectBinaries(copiedReference), copiedReference)
    assert.throws(() => indexValues(copiedReference, '', undefined, false), /unauthorized persistent binary reference/)
})

test('rejects unreferenced resources and accepts repeated references to one resource', () => {
    assert.throws(() => normalizeObjectBinaries({ src: reference(0), $binary: [new Uint8Array([1]), new Uint8Array([2])] }),
        /unreferenced object binary section/)
    const object = { src: reference(0), preview: reference(0), $binary: [new Uint8Array([1])] }
    const { normalized, values } = validate(object)
    assert.equal(normalized.binaries.length, 1)
    assert.equal(object.src.$binary, object.preview.$binary)
    assert.equal(values.has('src.$binary'), false)
})

test('an empty temporary collection remains incoming mode and authorizes no persistent references', () => {
    const object = { name: 'empty', $binary: [] }
    const normalized = normalizeObjectBinaries(object)
    assert.equal(Object.hasOwn(object, '$binary'), false)
    assert.doesNotThrow(() => indexValues(object, '', undefined, normalized))
    object.src = reference('unprovided-resource')
    assert.throws(() => indexValues(object, '', undefined, normalized), /unauthorized persistent binary reference/)
})

test('trusted persistent Leaf references remain opaque without incoming validation', () => {
    const values = indexValues({ name: 'stored', src: reference('trusted-existing-resource'), nested: [reference('another-stored-resource')] })
    assert.equal(values.get('name'), 'stored')
    assert.equal(values.has('src.$binary'), false)
    assert.equal(values.has('nested[0].$binary'), false)
})
