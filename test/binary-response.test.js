import test from 'node:test'
import assert from 'node:assert/strict'
import { decodeSegments, encodeSegments } from '@cocreate/coson'
import { applicationResponse } from '../src/server/trees/binary.js'

test('application binary response selects descriptors and preserves object-local references and views', () => {
    const firstBuffer = Uint8Array.from([90, 1, 2, 91])
    const first = firstBuffer.subarray(1, 3)
    const secondBuffer = Uint8Array.from([80, 3, 4, 5, 81])
    const second = secondBuffer.subarray(1, 4)
    const empty = new Uint8Array(0)
    const resident = {
        uuid: 'response-leaf',
        files: [{ preview: { $binary: 'resource-b' }, source: { $binary: 'resource-a' } },
            { src: { $binary: 'resource-b' }, empty: { $binary: 'resource-empty' } }]
    }
    const response = applicationResponse(resident, { binaries: [
        { uuid: 'resource-a', data: first },
        { uuid: 'resource-b', data: second },
        { uuid: 'resource-empty', data: empty },
        { uuid: 'omitted-resource', data: Uint8Array.from([6]) }
    ] })

    assert.notEqual(response, resident)
    assert.deepEqual(response.files.map(file => [file.preview?.$binary, file.source?.$binary, file.src?.$binary,
        file.empty?.$binary]), [[1, 0, undefined, undefined], [undefined, undefined, 1, 2]])
    assert.deepEqual(response.$binary, [first, second, empty])
    assert.equal(response.$binary[0], first)
    assert.equal(response.$binary[0].buffer, firstBuffer.buffer)
    assert.equal(response.$binary[0].byteOffset, first.byteOffset)
    assert.equal(response.$binary[0].byteLength, first.byteLength)
    assert.equal(resident.files[0].preview.$binary, 'resource-b')
    assert.equal(Object.hasOwn(resident, '$binary'), false)

    const decoded = decodeSegments(encodeSegments(response, { operators: false }), { operators: false })
    assert.deepEqual(decoded.files.map(file => [file.preview?.$binary, file.source?.$binary, file.src?.$binary,
        file.empty?.$binary]), [[0, 1, undefined, undefined], [undefined, undefined, 0, 2]])
    assert.deepEqual([...decoded.$binary[0]], [3, 4, 5])
    assert.deepEqual([...decoded.$binary[1]], [1, 2])
    assert.deepEqual([...decoded.$binary[2]], [])
})

test('selected-subset reconstruction omits unused resources and reuses repeated references', () => {
    const retained = Uint8Array.from([1, 2])
    const resident = { nested: [{ preview: { $binary: 'retained' } }, { source: { $binary: 'retained' } }] }
    const response = applicationResponse(resident, { binaries: [
        { uuid: 'omitted-first', data: Uint8Array.from([7]) },
        { uuid: 'retained', data: retained },
        { uuid: 'omitted-last', data: Uint8Array.from([8]) }
    ] })

    assert.deepEqual(response.nested.map(value => Object.values(value)[0].$binary), [0, 0])
    assert.deepEqual(response.$binary, [retained])
    assert.equal(response.$binary[0], retained)
    assert.deepEqual(resident.nested.map(value => Object.values(value)[0].$binary), ['retained', 'retained'])
})

test('metadata-only responses and ordinary objects keep their identity and have no empty collection', () => {
    const metadata = { uuid: 'metadata-only', name: 'plain' }
    const resources = { binaries: [{ uuid: 'omitted', data: Uint8Array.from([1]) }] }
    assert.equal(applicationResponse(metadata, resources), metadata)
    assert.equal(Object.hasOwn(metadata, '$binary'), false)

    const ordinary = { uuid: 'ordinary' }
    assert.equal(applicationResponse(ordinary), ordinary)
    assert.equal(Object.hasOwn(ordinary, '$binary'), false)
})

test('already detached response metadata is reused without another clone', () => {
    const view = Uint8Array.from([8, 9]).subarray(1)
    const detached = { files: [{ src: { $binary: 'resource' } }] }
    const response = applicationResponse(detached, { binaries: [{ uuid: 'resource', data: view }] }, true)

    assert.equal(response, detached)
    assert.equal(response.files[0].src.$binary, 0)
    assert.equal(response.$binary[0], view)
    assert.deepEqual([...response.$binary[0]], [9])
})

test('binary indexes are independent for separate application objects', () => {
    const first = applicationResponse({ src: { $binary: 'first' } }, {
        binaries: [{ uuid: 'first', data: Uint8Array.from([1]) }, { uuid: 'unused', data: Uint8Array.from([3]) }]
    })
    const second = applicationResponse({ src: { $binary: 'second' } }, {
        binaries: [{ uuid: 'unused', data: Uint8Array.from([4]) }, { uuid: 'second', data: Uint8Array.from([2]) }]
    })

    assert.equal(first.src.$binary, 0)
    assert.equal(second.src.$binary, 0)
    assert.deepEqual(first.$binary.map(value => [...value]), [[1]])
    assert.deepEqual(second.$binary.map(value => [...value]), [[2]])
})
