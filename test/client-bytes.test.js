import test from 'node:test'
import assert from 'node:assert/strict'
import { encodeSegments, decodeSegments } from '@cocreate/coson'
import { isSupportedTypedArray } from '@cocreate/utils'
import ClientDB from '../src/client/index.js'
import { normalizeReadSliceQuery } from '../src/read-modifiers.js'
import { createTestTree } from '../test-support/tree.mjs'
import { MemoryDisk } from '../test-support/memory-disk.mjs'
import { WebSocketServer } from '../../socket/src/core/index.js'
import { SocketClient } from '../../socket/src/client.js'
import { receiveSocketSegment, releaseSocketSegments, sendSocketSegments } from '../../socket/src/core/transport.js'

const request = query => ({
    execute: 'db.object.read', storage: 'test', database: 'app', array: 'media',
    filter: { query }
})

function clientFor(response, calls = []) {
    return ClientDB.init({ socket: { async send(payload) {
        calls.push(payload)
        return response(payload)
    } } })
}

test('remote $bytes responses restore requested representations at nested and array paths', async () => {
    const values = {
        nested: { bytes: { $binary: 0 } },
        rows: [{ bytes: { $binary: 1 } }],
        text: 'binary-safe text',
        keep: { $binary: 2 },
        $binary: [new Uint8Array([1, 2]), new Uint8Array([5, 6]), new Uint8Array([9, 10])]
    }
    const response = { execute: 'db.object.read', success: true, object: [values, structuredClone(values)] }
    const encoded = encodeSegments(response, { operators: true })
    const transported = decodeSegments(encoded, { operators: true })
    const client = await clientFor(() => transported)
    const result = await client.execute(request({
        'nested.bytes': { $bytes: { position: 1, length: 2, type: 'Uint16Array' } },
        'rows[0].bytes': { $bytes: { position: 1, length: 2, type: 'Uint8Array' } },
        text: { $bytes: { type: 'string', encoding: 'hex' } }
    }))
    assert.equal(result.success, true)
    assert.deepEqual([...new Uint8Array(result.object[0].$binary[0].buffer, result.object[0].$binary[0].byteOffset,
        result.object[0].$binary[0].byteLength)], [1, 2])
    assert.equal(result.object[0].$binary[0].constructor, Uint16Array)
    assert.deepEqual([...result.object[1].$binary[1]], [5, 6])
    assert.equal(result.object[1].$binary[1].constructor, Uint8Array)
    assert.equal(result.object[0].text, 'binary-safe text')
    assert.deepEqual([...result.object[0].$binary[2]], [9, 10])
})

test('remote $bytes supports all Utils representations, leaves already-correct values and applies to every result', async () => {
    const types = ['Uint8Array', 'Uint8ClampedArray', 'Int8Array', 'Uint16Array', 'Int16Array', 'Uint32Array',
        'Int32Array', 'Float16Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array']
        .filter(isSupportedTypedArray)
    const source = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0])
    const leaf = { $binary: types.map(() => new Uint8Array(source)) }
    types.forEach((type, index) => { leaf[type] = { $binary: index } })
    const client = await clientFor(() => ({ execute: 'db.object.read', success: true, object: [leaf, structuredClone(leaf)] }))
    const query = Object.fromEntries(types.map(type => [type, { $bytes: { type } }]))
    const result = await client.execute(request(query))
    for (const object of result.object) for (const type of types) {
        assert.equal(object.$binary[object[type].$binary].constructor, globalThis[type])
        assert.deepEqual([...new Uint8Array(object.$binary[object[type].$binary].buffer,
            object.$binary[object[type].$binary].byteOffset, object.$binary[object[type].$binary].byteLength)], [...source])
    }

    const arrayBufferClient = await clientFor(() => ({ execute: 'db.object.read', success: true,
        object: [{ bytes: { $binary: 0 }, $binary: [new Uint8Array([3, 4, 5])] }] }))
    const arrayBuffer = await arrayBufferClient.execute(request({ bytes: { $bytes: { type: 'ArrayBuffer' } } }))
    assert.equal(arrayBuffer.object[0].$binary[0].constructor, ArrayBuffer)
    assert.deepEqual([...new Uint8Array(arrayBuffer.object[0].$binary[0])], [3, 4, 5])

    const alreadyCorrect = new Uint16Array([7, 8])
    const unchangedClient = await clientFor(() => ({ execute: 'db.object.read', success: true,
        object: [{ bytes: { $binary: 0 }, $binary: [alreadyCorrect] }] }))
    const unchanged = await unchangedClient.execute(request({ bytes: { $bytes: { type: 'Uint16Array' } } }))
    assert.equal(unchanged.object[0].$binary[0], alreadyCorrect)

    const defaultBytes = new Uint8Array([6, 7])
    const defaultClient = await clientFor(() => ({ execute: 'db.object.read', success: true,
        object: [{ bytes: { $binary: 0 }, $binary: [defaultBytes] }] }))
    const defaultResult = await defaultClient.execute(request({ bytes: { $bytes: {} } }))
    assert.equal(defaultResult.object[0].$binary[0], defaultBytes)
    assert.equal(defaultResult.object[0].$binary[0].constructor, Uint8Array)

    const strings = ['utf8', 'binary', 'base64', 'hex']
    for (const encoding of strings) {
        const stringValues = { utf8: 'ABC', binary: 'ABC', base64: 'QUJD', hex: '414243' }
        const stringClient = await clientFor(() => ({ execute: 'db.object.read', success: true,
            object: [{ bytes: stringValues[encoding] }] }))
        const stringResult = await stringClient.execute(request({ bytes: { $bytes: { type: 'string', encoding } } }))
        assert.equal(stringResult.object[0].bytes, stringValues[encoding])
    }
})

test('missing and projected targets are skipped; slices and original request remain unchanged', async () => {
    const original = request({ 'rows[0].bytes': { $bytes: { position: 2, length: 1 } },
        name: { $slice: [0, 2] } })
    const before = structuredClone(original)
    const calls = []
    const client = await clientFor(payload => {
        calls.push(payload)
        return { execute: payload.execute, success: true, object: [{ name: 'n', rows: [{}] }] }
    })
    const response = await client.execute(original)
    assert.equal(response.success, true)
    assert.equal(response.object[0].rows[0].bytes, undefined)
    assert.deepEqual(original, before)
    assert.deepEqual(calls[0].filter, original.filter)
    assert.equal(original.organizationId, undefined)
    assert.equal(original.timeStamp, undefined)
    assert.deepEqual(normalizeReadSliceQuery(original.filter.query).slices.get('name'), [0, 2])
})

test('grouped and paginated response Leaves are reconstructed at their resolved paths', async () => {
    const client = await clientFor(payload => ({ execute: payload.execute, success: true, filter: { index: 2, limit: 1 },
        object: [{ group: 'g', value: { bytes: { $binary: 0 } }, $binary: [new Uint8Array([31, 32])] }] }))
    const response = await client.execute(request({ 'value.bytes': { $bytes: { type: 'Int16Array' } } }))
    const entry = response.object[0].$binary[response.object[0].value.bytes.$binary]
    assert.equal(response.filter.index, 2)
    assert.equal(entry.constructor, Int16Array)
    assert.deepEqual([...new Uint8Array(entry.buffer, entry.byteOffset, entry.byteLength)], [31, 32])
})

test('unsuccessful server responses bypass reconstruction and retain their error payload', async () => {
    const serverFailure = { execute: 'db.object.read', success: false, error: ['read denied'],
        object: [{ bytes: new Uint8Array([1, 2, 3]) }] }
    const client = await clientFor(() => serverFailure)
    const response = await client.execute(request({ bytes: { $bytes: { type: 'Uint16Array' } } }))
    assert.equal(response, serverFailure)
    assert.deepEqual(response.error, ['read denied'])
    assert.equal(response.object[0].bytes.constructor, Uint8Array)
})

test('failed conversion rejects the whole response and does not ingest a partial response', async () => {
    let opens = 0
    const prior = globalThis.indexedDB
    globalThis.indexedDB = { open() { opens++; throw new Error('unexpected local access') } }
    try {
        const client = await clientFor(() => ({ execute: 'db.object.read', success: true, object: [
            { good: new Uint8Array([1, 2]), bad: new Uint8Array([1, 2, 3]) }
        ] }))
        const response = await client.execute(request({
            good: { $bytes: { type: 'Uint16Array' } }, bad: { $bytes: { type: 'Uint16Array' } }
        }))
        assert.equal(response.success, false)
        assert.match(response.error[0], /incompatible with Uint16Array/)
        assert.equal(Object.hasOwn(response, 'object'), false)
        assert.equal(opens, 0)
    } finally {
        if (prior === undefined) delete globalThis.indexedDB
        else globalThis.indexedDB = prior
    }
})

test('ordinary response path is unchanged; local-only and disconnected $bytes fail explicitly', async () => {
    let opens = 0
    const prior = globalThis.indexedDB
    globalThis.indexedDB = { open() { opens++; throw new Error('test IndexedDB boundary') } }
    try {
        const ordinary = await clientFor(payload => ({ execute: payload.execute, success: true, object: [] }))
        const ordinaryResponse = await ordinary.execute({ execute: 'db.object.read', organizationId: 'test-org', filter: {} })
        assert.equal(ordinaryResponse.success, true)
        assert.deepEqual(ordinaryResponse.object, [])
        assert.ok(opens > 0)
        opens = 0
        const local = await clientFor(() => { throw new Error('should not send') })
        const localResponse = await local.execute(request({ bytes: { $bytes: {} } }), { localOnly: true })
        assert.equal(localResponse.success, false)
        assert.match(localResponse.error[0], /require remote DB execution/)
        assert.equal(opens, 0)
        const disconnected = await clientFor(() => Promise.reject(new Error('Socket is not open')))
        const disconnectedResponse = await disconnected.execute(request({ bytes: { $bytes: {} } }))
        assert.equal(disconnectedResponse.success, false)
        assert.match(disconnectedResponse.error[0], /Socket is not open/)
        const noResponse = await clientFor(() => undefined)
        const noResponseResult = await noResponse.execute(request({ bytes: { $bytes: {} } }))
        assert.equal(noResponseResult.success, false)
        assert.match(noResponseResult.error[0], /Remote DB returned an invalid response/)
        const emptyResponse = await clientFor(() => ({}))
        const emptyResult = await emptyResponse.execute(request({ bytes: { $bytes: {} } }))
        assert.equal(emptyResult.success, false)
        assert.match(emptyResult.error[0], /Remote DB returned an invalid response/)
        let sent = false
        const unsupported = await clientFor(() => { sent = true })
        const unsupportedResult = await unsupported.execute(request({ bytes: { $bytes: { type: 'NotTypedArray' } } }))
        assert.equal(unsupportedResult.success, false)
        assert.match(unsupportedResult.error[0], /Unsupported \$bytes output type/)
        assert.equal(sent, false)
    } finally {
        if (prior === undefined) delete globalThis.indexedDB
        else globalThis.indexedDB = prior
    }
})

test('Socket-to-DB $bytes round trip restores the requested representation and avoids snapshot ingestion', { timeout: 10000 }, async t => {
    await SocketClient.init()
    const tree = await createTestTree({ persistence: new MemoryDisk() })
    const created = await tree.execute({ organizationId: 'standalone', storage: 'test', database: 'app', array: 'media',
        execute: 'object.create', object: { uuid: 'remote-byte-leaf', source: { $binary: 0 },
            $binary: [new Uint8Array([10, 20, 30, 40, 50])] } })
    assert.equal(created.success, true, created.error?.join('; '))
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    await new Promise(resolve => server.once('listening', resolve))
    const host = `ws://127.0.0.1:${server.address().port}`
    const organizationId = 'standalone'
    const url = `${host}/${organizationId}`
    const serverRanges = []
    server.on('connection', socket => {
        const receiver = {}
        sendSocketSegments(socket, encodeSegments({ execute: 'connect', connectedKey: `/${organizationId}` }, { operators: false }))
        socket.on('message', async (frame, isBinary) => {
            const complete = receiveSocketSegment(receiver, frame, isBinary)
            if (!complete) return
            const incoming = decodeSegments(complete, { operators: false })
            releaseSocketSegments(receiver, complete)
            const result = await tree.execute({ ...incoming, execute: incoming.execute.replace(/^db\./, '') })
            const reference = result.object?.[0]?.source?.$binary
            serverRanges.push(result.object?.[0]?.$binary?.[reference])
            await sendSocketSegments(socket, encodeSegments({ ...result, execute: incoming.execute, uuid: incoming.uuid,
                response: true, broadcastSender: false }, { operators: true }))
        })
    })
    t.after(async () => {
        const clientSocket = SocketClient.get(url)
        if (clientSocket) {
            clientSocket.onclose = null
            clientSocket.onerror = null
            clientSocket.terminate()
            SocketClient.delete(url)
        }
        for (const socket of server.clients) socket.terminate()
        await new Promise(resolve => server.close(resolve))
        await tree.close()
    })
    let localOpens = 0
    const previousIndexedDB = globalThis.indexedDB
    globalThis.indexedDB = { open() { localOpens++; throw new Error('unexpected snapshot ingestion') } }
    try {
        const client = await ClientDB.init({ socket: SocketClient })
        const result = await client.execute({ execute: 'db.object.read', host, organizationId, storage: 'test',
            database: 'app', array: 'media', object: { uuid: 'remote-byte-leaf' },
            filter: { query: { source: { $bytes: { position: 1, length: 2, type: 'Uint16Array' } } } } })
        assert.equal(result.success, true, result.error?.join('; '))
        const binary = result.object[0].$binary[result.object[0].source.$binary]
        assert.equal(binary.constructor, Uint16Array)
        assert.deepEqual([...new Uint8Array(binary.buffer, binary.byteOffset, binary.byteLength)], [20, 30])
        assert.deepEqual([...new Uint8Array(serverRanges[0].buffer, serverRanges[0].byteOffset,
            serverRanges[0].byteLength)], [20, 30])
        assert.equal(localOpens, 0)
    } finally {
        if (previousIndexedDB === undefined) delete globalThis.indexedDB
        else globalThis.indexedDB = previousIndexedDB
    }
})
