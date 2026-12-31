import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeObjectBinaries } from '../src/server/trees/binary.js'

const reference = index => ({ $binary: index })

test('normalizes a single binary resource without copying its byte view', () => {
    const backing = new ArrayBuffer(12)
    const bytes = new Uint8Array(backing, 3, 5)
    bytes.set([4, 8, 15, 16, 23])
    const input = { uuid: 'leaf-uuid', src: reference(0), $binary: [bytes] }

    const result = normalizeObjectBinaries(input)

    assert.equal(result.object, input)
    assert.equal(Object.hasOwn(input, '$binary'), false)
    assert.equal(typeof input.src.$binary, 'string')
    assert.match(result.binaries[0].uuid, /^[0-9a-f]{32}$/)
    assert.equal(result.binaries.length, 1)
    assert.notEqual(result.binaries[0].uuid, input.uuid)
    assert.equal(result.binaries[0].data, bytes)
    assert.equal(result.binaries[0].data.buffer, backing)
    assert.equal(result.binaries[0].data.byteOffset, 3)
    assert.equal(result.binaries[0].data.byteLength, 5)
    assert.deepEqual([...result.binaries[0].data], [4, 8, 15, 16, 23])
})

test('normalizes nested object and array references and reuses UUIDs for repeated indexes', () => {
    const first = new Uint8Array([1, 2])
    const second = new Uint8Array([1, 2])
    const input = {
        image: { src: reference(0) },
        attachments: [{ src: reference(1) }, { preview: reference(0) }],
        $binary: [first, second]
    }

    const { object, binaries } = normalizeObjectBinaries(input)

    assert.equal(object.image.src.$binary, object.attachments[1].preview.$binary)
    assert.notEqual(object.image.src.$binary, object.attachments[0].src.$binary)
    assert.equal(binaries.length, 2)
    assert.deepEqual(binaries.map(item => item.data), [first, second])
    assert.equal(new Set(binaries.map(item => item.uuid)).size, 2)
})

test('supports empty byte resources and empty collections', () => {
    const bytes = new Uint8Array(0)
    const input = { value: reference(0), $binary: [bytes] }
    const normalized = normalizeObjectBinaries(input)
    assert.equal(normalized.binaries[0].data, bytes)
    assert.equal(normalized.binaries[0].data.byteLength, 0)

    const empty = { name: 'ordinary', $binary: [] }
    assert.deepEqual(normalizeObjectBinaries(empty), { object: empty, binaries: [] })
    assert.equal(Object.hasOwn(empty, '$binary'), false)
})

test('retains Buffer subarray backing storage and byte offset when supplied', () => {
    const backing = Buffer.from([90, 3, 4, 5, 91])
    const bytes = backing.subarray(1, 4)
    const input = { src: reference(0), $binary: [bytes] }
    const { binaries } = normalizeObjectBinaries(input)

    assert.equal(binaries[0].data, bytes)
    assert.equal(binaries[0].data.buffer, bytes.buffer)
    assert.equal(binaries[0].data.byteOffset, bytes.byteOffset)
    assert.equal(binaries[0].data.byteLength, 3)
    assert.deepEqual([...binaries[0].data], [3, 4, 5])
})

test('returns ordinary objects unchanged without allocating a result wrapper', () => {
    const input = {
        binary: 'ordinary property',
        description: 'binary[0]',
        nested: { binary: [1, 2, 3] }
    }
    const result = normalizeObjectBinaries(input)
    assert.equal(result, input)
    assert.deepEqual(input, {
        binary: 'ordinary property',
        description: 'binary[0]',
        nested: { binary: [1, 2, 3] }
    })
})

test('ordinary normalization checks only for the top-level collection and does not traverse', () => {
    let traversed = false
    const input = new Proxy({ name: 'ordinary' }, {
        ownKeys(target) { traversed = true; return Reflect.ownKeys(target) }
    })
    assert.equal(normalizeObjectBinaries(input), input)
    assert.equal(traversed, false)
})

test('does not authorize or extract persistent UUID references', () => {
    const persistent = { src: reference('client-supplied-uuid'), $binary: [new Uint8Array([1])] }
    assert.throws(() => normalizeObjectBinaries(persistent), /invalid object binary reference/)

    const withoutCollection = { src: reference('existing-uuid') }
    const result = normalizeObjectBinaries(withoutCollection)
    assert.equal(result, withoutCollection)
})

test('rejects invalid indexes, missing entries, unused entries and unsupported collections', () => {
    for (const index of [-1, 0.5, NaN, Infinity, '0', 'uuid']) {
        const input = { src: reference(index), $binary: [new Uint8Array([1])] }
        assert.throws(() => normalizeObjectBinaries(input), /invalid object binary reference/)
        assert.equal(input.src.$binary, index)
        assert.equal(Object.hasOwn(input, '$binary'), true)
    }

    assert.throws(() => normalizeObjectBinaries({ src: reference(0), $binary: [] }), /invalid object binary reference/)
    assert.throws(() => normalizeObjectBinaries({ src: reference(0), $binary: [,] }), /invalid object binary entry/)
    assert.throws(() => normalizeObjectBinaries({ src: reference(0), $binary: [new Uint8Array([1]), new Uint8Array([2])] }), /unreferenced object binary section/)
    assert.throws(() => normalizeObjectBinaries({ src: reference(0), $binary: ['bytes'] }), /invalid object binary entry/)
    assert.throws(() => normalizeObjectBinaries({ $binary: 'not-an-array' }), /object \$binary must be an array/)
    assert.throws(() => normalizeObjectBinaries({ src: reference(0), $binary: undefined }), /object \$binary must be an array/)
})

test('rejects shared buffers and validates before changing any reference', () => {
    if (typeof SharedArrayBuffer !== 'undefined') {
        const shared = new SharedArrayBuffer(1)
        const input = { first: reference(0), $binary: [new Uint8Array(shared)] }
        assert.throws(() => normalizeObjectBinaries(input), /shared binary buffers are unsupported/)
        assert.equal(input.first.$binary, 0)
        assert.equal(Object.hasOwn(input, '$binary'), true)
    }

    const frozen = Object.freeze(reference(0))
    const input = { first: reference(0), second: frozen, $binary: [new Uint8Array([1])] }
    assert.throws(() => normalizeObjectBinaries(input), /object binary reference must be writable/)
    assert.equal(input.first.$binary, 0)
    assert.equal(input.second.$binary, 0)
    assert.equal(Object.hasOwn(input, '$binary'), true)
})

test('normalizes each object independently with independent binary identities', () => {
    const aBytes = new Uint8Array([1])
    const bBytes = new Uint8Array([1])
    const a = { value: reference(0), $binary: [aBytes] }
    const b = { value: reference(0), $binary: [bBytes] }
    const first = normalizeObjectBinaries(a)
    const second = normalizeObjectBinaries(b)

    assert.notEqual(first.binaries[0].uuid, second.binaries[0].uuid)
    assert.notEqual(a.value.$binary, b.value.$binary)
    assert.equal(first.binaries[0].data, aBytes)
    assert.equal(second.binaries[0].data, bBytes)
})
