import test from 'node:test'
import assert from 'node:assert/strict'
import { createBinaryValidationContext, normalizeObjectBinaries } from '../src/server/trees/binary.js'
import { indexValues } from '../src/server/trees/tree/leaves.js'

const reference = value => ({ $binary: value })
const validate = object => {
    const normalized = normalizeObjectBinaries(object)
    return { normalized, values: indexValues(object, '', undefined, createBinaryValidationContext(normalized)) }
}

test('validates ordinary objects without changing ordinary indexing', () => {
    const object = { binary: 'ordinary property', description: 'binary[0]', nested: { binary: [1, 2, 3] } }
    const { normalized, values } = validate(object)
    assert.equal(normalized.object, object)
    assert.deepEqual(normalized.binaries, [])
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

test('rejects persistent references that were not extracted by this normalization', () => {
    for (const id of ['missing-resource', 'other-leaf', 'other-array', 'other-database', 'other-organization', 'a'.repeat(32)]) {
        const object = { src: reference(id) }
        const normalized = normalizeObjectBinaries(object)
        assert.throws(() => indexValues(object, '', undefined, createBinaryValidationContext(normalized)), /unauthorized persistent binary reference/)
    }
})

test('rejects numeric, empty, null, undefined, and unsupported references without a collection', () => {
    for (const id of [0, -1, 0.5, '', null, undefined, {}, []]) {
        const object = { src: reference(id) }
        const normalized = normalizeObjectBinaries(object)
        assert.throws(() => indexValues(object, '', undefined, createBinaryValidationContext(normalized)), /invalid persistent binary reference/)
    }
})

test('rejects malformed marker objects and nested temporary collections', () => {
    const malformed = { src: { $binary: 'resource-id', label: 'extra marker property' } }
    const malformedResult = normalizeObjectBinaries(malformed)
    assert.throws(() => indexValues(malformed, '', undefined, createBinaryValidationContext(malformedResult)), /invalid persistent binary reference/)

    const nested = { metadata: { $binary: [new Uint8Array([1])] } }
    const nestedResult = normalizeObjectBinaries(nested)
    assert.throws(() => indexValues(nested, '', undefined, createBinaryValidationContext(nestedResult)), /invalid persistent binary reference/)

    const withRootCollection = {
        src: { $binary: 0, label: 'extra marker property' },
        $binary: [new Uint8Array([1])]
    }
    assert.throws(() => normalizeObjectBinaries(withRootCollection), /invalid object binary marker/)
})

test('rejects references added or changed after normalization', () => {
    const object = { src: reference(0), $binary: [new Uint8Array([1])] }
    const normalized = normalizeObjectBinaries(object)
    object.extra = reference('not-extracted')
    assert.throws(() => indexValues(object, '', undefined, createBinaryValidationContext(normalized)), /unauthorized persistent binary reference/)

    const changed = { src: reference(0), $binary: [new Uint8Array([1])] }
    const changedResult = normalizeObjectBinaries(changed)
    changed.src.$binary = 'different-resource'
    assert.throws(() => indexValues(changed, '', undefined, createBinaryValidationContext(changedResult)), /unauthorized persistent binary reference/)
})

test('does not authorize one object with another object normalization context', () => {
    const first = { src: reference(0), $binary: [new Uint8Array([1])] }
    const second = { src: reference(0), $binary: [new Uint8Array([2])] }
    const firstResult = normalizeObjectBinaries(first)
    normalizeObjectBinaries(second)
    first.src.$binary = second.src.$binary
    assert.throws(() => indexValues(first, '', undefined, createBinaryValidationContext(firstResult)), /unauthorized persistent binary reference/)
})

test('validates multiple objects independently and rejects reused or forged contexts', () => {
    const first = { src: reference(0), $binary: [new Uint8Array([1])] }
    const second = { src: reference(0), $binary: [new Uint8Array([2])] }
    const firstResult = normalizeObjectBinaries(first)
    const secondResult = normalizeObjectBinaries(second)

    assert.doesNotThrow(() => indexValues(first, '', undefined, createBinaryValidationContext(firstResult)))
    assert.doesNotThrow(() => indexValues(second, '', undefined, createBinaryValidationContext(secondResult)))
    assert.throws(() => createBinaryValidationContext(firstResult), /fresh normalization result/)
    assert.throws(() => createBinaryValidationContext({ object: first, binaries: firstResult.binaries }), /fresh normalization result/)
    const mismatched = normalizeObjectBinaries(first)
    assert.throws(() => indexValues(second, '', undefined, createBinaryValidationContext(mismatched)), /not reusable/)
    const singleUse = normalizeObjectBinaries({ name: 'single use' })
    const context = createBinaryValidationContext(singleUse)
    indexValues(singleUse.object, '', undefined, context)
    assert.throws(() => indexValues(singleUse.object, '', undefined, context), /not reusable/)
    assert.throws(() => indexValues({ src: reference('forged') }, '', undefined, {
        object: { src: reference('forged') }, references: new Set(['forged']), seen: new Set(), active: true, indexed: false
    }), /not internal/)

    const staleObject = { src: reference(0), $binary: [new Uint8Array([1])] }
    const stale = normalizeObjectBinaries(staleObject)
    normalizeObjectBinaries(staleObject)
    assert.throws(() => createBinaryValidationContext(stale), /fresh normalization result/)
})

test('trusted persistent Leaf references remain opaque without an incoming validation context', () => {
    const values = indexValues({ name: 'stored', src: reference('trusted-existing-resource'), nested: [reference('another-stored-resource')] })
    assert.equal(values.get('name'), 'stored')
    assert.equal(values.has('src.$binary'), false)
    assert.equal(values.has('nested[0].$binary'), false)
})
