import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { init, persistencePath } from '../src/server/persistence/index.js'
import { initDisk } from '../src/server/persistence/disk.js'

const scope = { organizationId: 'binary-org', seeds: { storage: 'production', database: 'app', array: 'items' } }
const binary = (operation, uuid = 'binary-uuid', data) => ({ operation, kind: 'binary', ...scope, uuid,
    ...(data === undefined ? {} : { data }) })
const diskPath = request => persistencePath(request)
const bytes = value => Buffer.from(value)

async function fixture(t, options = {}) {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-binary-'))
    const persistence = await init({ directory, onError: error => { throw error }, ...options })
    t.after(async () => { await persistence.idle(); await rm(directory, { recursive: true, force: true }) })
    return { directory, persistence }
}

test('binary addresses use the complete named array scope and an encoded UUID', () => {
    const uuid = 'binary-uuid'
    const expected = `binary-org/production/app/items/binary/${Buffer.from(uuid).toString('hex')}`
    assert.equal(diskPath(binary('write', uuid)), expected)
    assert.equal(expected.endsWith('.json'), false)
    assert.equal(diskPath({ operation: 'write', kind: 'file', path: 'legacy/raw.bin' }), 'legacy/raw.bin')

    const addresses = [
        binary('read'),
        { ...binary('read'), organizationId: 'other-org' },
        { ...binary('read'), seeds: { ...scope.seeds, storage: 'development' } },
        { ...binary('read'), seeds: { ...scope.seeds, database: 'other-app' } },
        { ...binary('read'), seeds: { ...scope.seeds, array: 'other-items' } }
    ].map(diskPath)
    assert.equal(new Set(addresses).size, addresses.length)
    assert.ok(addresses[0].startsWith('binary-org/production/app/items/binary/'))
    assert.ok(addresses[1].startsWith('other-org/production/app/items/binary/'))
    assert.ok(addresses[2].startsWith('binary-org/development/app/items/binary/'))
    assert.ok(addresses[3].startsWith('binary-org/production/other-app/items/binary/'))
    assert.ok(addresses[4].startsWith('binary-org/production/app/other-items/binary/'))

    const traversal = diskPath({ ...binary('read', '../outside'), organizationId: '../outside',
        seeds: { storage: '../storage', database: 'app/../../other', array: '..' } })
    assert.equal(traversal.split('/').some(part => part === '.' || part === '..'), false)
    assert.equal(resolve('/tmp/binary-root', traversal).startsWith('/tmp/binary-root/'), true)
    assert.ok(traversal.includes('/binary/'))
})

test('binary addresses reject missing or invalid UUID and hierarchy components', () => {
    const resolve = value => diskPath({ operation: 'read', kind: 'binary', ...scope, uuid: 'binary-uuid', ...value })
    assert.throws(() => resolve({ organizationId: undefined }), /organizationId must be a non-empty string/)
    assert.throws(() => resolve({ uuid: undefined }), /Disk binary requires uuid/)
    assert.throws(() => resolve({ uuid: '' }), /Disk binary requires uuid/)
    assert.throws(() => resolve({ uuid: 12 }), /Disk binary requires uuid/)
    assert.throws(() => resolve({ seeds: {} }), /requires storage, database, and array scope/)
    assert.throws(() => resolve({ seeds: { storage: 'production', database: 'app' } }), /requires storage, database, and array scope/)
    assert.throws(() => resolve({ seeds: { storage: 4, database: 'app', array: 'items' } }), /contiguous named scope/)
    assert.throws(() => resolve({ seeds: { storage: 'production', database: 'app', array: '' } }), /contiguous named scope/)
    assert.throws(() => resolve({ uuid: 'x'.repeat(128) }), /binary uuid exceeds/)
    assert.throws(() => diskPath({ operation: 'list', kind: 'binary', ...scope, uuid: 'binary-uuid' }), /requires kind "directory"/)
})

test('binary resources preserve bytes through accepted reads, drain, replacement, delete, and restart', async t => {
    const { directory, persistence } = await fixture(t)
    const views = [
        ['plain', Uint8Array.from([0, 1, 2, 127, 128, 254, 255])],
        ['offset', Uint8Array.from([99, 0, 1, 2, 127, 128, 254, 255, 99]).subarray(1, 8)],
        ['buffer', Buffer.from([0, 1, 2, 127, 128, 254, 255])],
        ['buffer-offset', Buffer.from([99, 0, 1, 2, 127, 128, 254, 255, 99]).subarray(1, 8)],
        ['empty', new Uint8Array(0)]
    ]
    const paths = []
    assert.equal(await persistence.execute({ ...binary('has', 'missing'), operation: 'has' }), false)
    assert.equal(await persistence.execute({ ...binary('read', 'missing'), bytes: true }), undefined)
    assert.equal((await persistence.execute(binary('delete', 'missing'))).accepted, true)
    for (const [uuid, value] of views) {
        const request = binary('write', uuid, value)
        const expected = bytes(value)
        const accepted = await persistence.execute(request)
        assert.equal(accepted.accepted, true)
        const pendingRead = await persistence.execute({ ...request, operation: 'read', bytes: true })
        assert.deepEqual(bytes(pendingRead), expected)
        assert.equal(await persistence.execute({ ...request, operation: 'has' }), true)
        paths.push([uuid, expected])
    }
    await persistence.idle()
    for (const [uuid, expected] of paths) {
        const persistedPath = join(directory, diskPath(binary('read', uuid)))
        const stored = await readFile(persistedPath)
        assert.deepEqual(stored, expected)
        assert.equal((await persistence.execute({ ...binary('read', uuid), bytes: true })).byteLength, expected.byteLength)
    }

    const replacement = Uint8Array.from([8, 7, 6, 5])
    await persistence.execute(binary('write', 'plain', replacement))
    assert.deepEqual(bytes(await persistence.execute({ ...binary('read', 'plain'), bytes: true })), bytes(replacement))
    await persistence.idle()
    assert.deepEqual(await readFile(join(directory, diskPath(binary('read', 'plain')))), bytes(replacement))

    await persistence.execute(binary('delete', 'plain'))
    assert.equal(await persistence.execute({ ...binary('has', 'plain') }), false)
    assert.equal(await persistence.execute({ ...binary('read', 'plain'), bytes: true }), undefined)
    await persistence.execute(binary('write', 'plain', Uint8Array.from([3, 4, 5])))
    await persistence.idle()
    assert.deepEqual(await readFile(join(directory, diskPath(binary('read', 'plain')))), Buffer.from([3, 4, 5]))

    const restarted = await init({ directory, onError: error => { throw error } })
    assert.deepEqual(bytes(await restarted.execute({ ...binary('read', 'plain'), bytes: true })), Buffer.from([3, 4, 5]))
    await restarted.idle()
})

test('file and binary resources persist complete standard ArrayBuffer views', async t => {
    const { directory, persistence } = await fixture(t)
    const workingDirectory = await mkdtemp(join(tmpdir(), 'cocreate-binary-cwd-'))
    const originalDirectory = process.cwd()
    process.chdir(workingDirectory)
    try {
        const typed = (Constructor, values) => {
            const bytesPerElement = Constructor.BYTES_PER_ELEMENT
            const backing = new ArrayBuffer(bytesPerElement * 5)
            const view = new Constructor(backing, bytesPerElement, values.length)
            values.forEach((value, index) => { view[index] = value })
            return view
        }
        const views = [
            ['uint8', typed(Uint8Array, [1, 250])],
            ['uint8-clamped', typed(Uint8ClampedArray, [1, 300])],
            ['int8', typed(Int8Array, [-1, 99])],
            ['uint16', typed(Uint16Array, [0x1234, 0xabcd])],
            ['int16', typed(Int16Array, [-2, 0x1234])],
            ['uint32', typed(Uint32Array, [0x12345678, 0x90abcdef])],
            ['int32', typed(Int32Array, [-2, 0x12345678])],
            ['float32', typed(Float32Array, [1.5, -2.25])],
            ['float64', typed(Float64Array, [Math.PI, -1.25])],
            ['bigint64', typed(BigInt64Array, [-2n, 0x0102030405060708n])],
            ['biguint64', typed(BigUint64Array, [0x0102030405060708n, 0xfedcba9876543210n])]
        ]
        const dataViewBuffer = new ArrayBuffer(24)
        const dataView = new DataView(dataViewBuffer, 3, 13)
        dataView.setUint16(1, 0x1234, true)
        dataView.setFloat32(4, -2.5, true)
        views.push(['dataview', dataView])
        const bufferBacking = new ArrayBuffer(20)
        new Uint8Array(bufferBacking).set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
        views.push(['buffer', Buffer.from(bufferBacking, 3, 7)])
        views.push(['arraybuffer', Uint8Array.from([3, 1, 4, 1, 5, 9]).buffer])
        views.push(['empty-view', new Uint16Array(new ArrayBuffer(12), 2, 0)])
        views.push(['empty-arraybuffer', new ArrayBuffer(0)])
        const shared = new ArrayBuffer(32)
        const firstSharedView = new Uint8Array(shared, 3, 5)
        const secondSharedView = new Uint16Array(shared, 10, 2)
        firstSharedView.set([7, 6, 5, 4, 3])
        secondSharedView.set([0x1234, 0xabcd])
        views.push(['shared-first', firstSharedView], ['shared-second', secondSharedView])

        const cases = []
        for (const kind of ['file', 'binary']) {
            for (const [name, value] of views) {
                const uuid = `${kind}-${name}`
                const request = kind === 'binary'
                    ? binary('write', uuid, value)
                    : { ...scope, operation: 'write', kind: 'file', path: `raw/${uuid}`, data: value }
                const expected = value instanceof ArrayBuffer
                    ? Buffer.from(new Uint8Array(value))
                    : Buffer.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))
                const view = value instanceof ArrayBuffer
                    ? Buffer.from(value)
                    : Buffer.from(value.buffer, value.byteOffset, value.byteLength)
                if (ArrayBuffer.isView(value)) {
                    assert.equal(view.buffer, value.buffer)
                    assert.equal(view.byteOffset, value.byteOffset)
                    assert.equal(view.byteLength, value.byteLength)
                }
                assert.equal((await persistence.execute(request)).accepted, true)
                assert.deepEqual(Buffer.from(await persistence.execute({ ...request, operation: 'read', bytes: true })), expected)
                cases.push({ request, expected })
            }
        }
        await persistence.idle()
        for (const { request, expected } of cases)
            assert.deepEqual(await readFile(join(directory, diskPath(request))), expected)

        const restarted = await init({ directory, onError: error => { throw error } })
        for (const { request, expected } of cases)
            assert.deepEqual(Buffer.from(await restarted.execute({ ...request, operation: 'read', bytes: true })), expected)
        await restarted.idle()
    } finally {
        process.chdir(originalDirectory)
        await rm(workingDirectory, { recursive: true, force: true })
    }
})

test('byte-view writes retain queued mutation timing and snapshot bytes at acceptance', async t => {
    const { directory, persistence } = await fixture(t)
    const immediate = Uint8Array.from([1, 2, 3])
    const immediateWrite = persistence.execute(binary('write', 'immediate', immediate))
    immediate.fill(0x31)
    assert.equal((await immediateWrite).accepted, true)
    immediate.fill(0x42)
    assert.deepEqual(Buffer.from(await persistence.execute({ ...binary('read', 'immediate'), bytes: true })), Buffer.from([0x31, 0x31, 0x31]))

    const firstWrite = persistence.execute(binary('write', 'queue-first', Buffer.alloc(1024 * 1024, 0x11)))
    const queued = Uint8Array.from([4, 5, 6])
    const queuedWrite = persistence.execute(binary('write', 'queue-second', queued))
    queued.fill(0x52)
    assert.equal((await firstWrite).accepted, true)
    assert.equal((await queuedWrite).accepted, true)
    queued.fill(0x63)
    assert.deepEqual(Buffer.from(await persistence.execute({ ...binary('read', 'queue-second'), bytes: true })), Buffer.from([0x52, 0x52, 0x52]))
    await persistence.idle()
    assert.deepEqual(await readFile(join(directory, diskPath(binary('read', 'immediate')))), Buffer.from([0x31, 0x31, 0x31]))
    assert.deepEqual(await readFile(join(directory, diskPath(binary('read', 'queue-second')))), Buffer.from([0x52, 0x52, 0x52]))

    if (typeof SharedArrayBuffer !== 'undefined') {
        const shared = new Uint8Array(new SharedArrayBuffer(3))
        shared.set([7, 8, 9])
        const sharedWrite = persistence.execute(binary('write', 'shared-buffer-legacy', shared))
        shared.fill(0x71)
        assert.equal((await sharedWrite).accepted, true)
        shared.fill(0x72)
        assert.deepEqual(Buffer.from(await persistence.execute({ ...binary('read', 'shared-buffer-legacy'), bytes: true })), Buffer.from([0x71, 0x71, 0x71]))
    }
})

test('binary operation-log recovery materializes accepted raw bytes without a wrapper', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-binary-recovery-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const request = binary('write', 'recovered-binary', Uint8Array.from([17, 34, 51, 68]))
    const { data: payload, ...metadata } = request
    const logDirectory = join(directory, request.organizationId, ...Object.values(request.seeds), 'log', '0')
    await mkdir(logDirectory, { recursive: true })
    const header = Buffer.alloc(9)
    const encodedMetadata = Buffer.from(JSON.stringify(metadata))
    header.writeUInt32LE(encodedMetadata.length, 1)
    header.writeUInt32LE(payload.byteLength, 5)
    await writeFile(join(logDirectory, 'incoming'), Buffer.concat([header, encodedMetadata, payload]))

    const persistence = await init({ directory, onError: error => { throw error } })
    assert.deepEqual(bytes(await persistence.execute({ ...request, operation: 'read', bytes: true })), bytes(payload))
    await persistence.idle()
    const persisted = await readFile(join(directory, diskPath({ ...request, operation: 'read' })))
    assert.deepEqual(persisted, bytes(payload))
    assert.equal(persisted.toString('utf8').startsWith('{'), false)
})

test('pending staged and materialized binary reads return only requested byte ranges', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-binary-range-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const stagedRequest = binary('write', 'staged-range')
    const stagedData = Buffer.from([10, 11, 12, 13, 14, 15, 16])
    const logDirectory = join(directory, stagedRequest.organizationId, ...Object.values(stagedRequest.seeds), 'log', '0')
    await mkdir(logDirectory, { recursive: true })
    const metadata = Buffer.from(JSON.stringify(stagedRequest))
    const header = Buffer.alloc(9)
    header.writeUInt32LE(metadata.length, 1)
    header.writeUInt32LE(stagedData.length, 5)
    await writeFile(join(logDirectory, 'stage'), Buffer.concat([header, metadata, stagedData]))

    const disk = await initDisk({ directory, onError: error => { throw error } }, () => {})
    assert.deepEqual(await disk.execute({ ...stagedRequest, operation: 'read', bytes: true, position: 2, length: 3 }),
        Buffer.from([12, 13, 14]))
    assert.deepEqual(await disk.execute({ ...stagedRequest, operation: 'read', bytes: true, position: 6 }), Buffer.from([16]))
    assert.deepEqual(await disk.execute({ ...stagedRequest, operation: 'read', bytes: true, length: 0 }), Buffer.alloc(0))
    await disk.idle()

    const restarted = await init({ directory, onError: error => { throw error } })
    assert.deepEqual(await restarted.execute({ ...stagedRequest, operation: 'read', bytes: true, position: 1, length: 4 }),
        Buffer.from([11, 12, 13, 14]))
    await restarted.idle()
})

test('binary read ranges clamp at EOF, preserve full reads and retain missing-resource behavior', async t => {
    const { persistence } = await fixture(t)
    const request = binary('write', 'range-boundaries', Buffer.from([0, 1, 2, 3, 4]))
    await persistence.execute(request)
    assert.deepEqual(Buffer.from(await persistence.execute({ ...request, operation: 'read', bytes: true, position: 2, length: 99 })),
        Buffer.from([2, 3, 4]))
    assert.deepEqual(Buffer.from(await persistence.execute({ ...request, operation: 'read', bytes: true, position: 5, length: 2 })), Buffer.alloc(0))
    assert.deepEqual(Buffer.from(await persistence.execute({ ...request, operation: 'read', bytes: true, position: 50 })), Buffer.alloc(0))
    assert.deepEqual(Buffer.from(await persistence.execute({ ...request, operation: 'read', bytes: true, length: 2 })), Buffer.from([0, 1]))
    assert.deepEqual(Buffer.from(await persistence.execute({ ...request, operation: 'read', bytes: true })), Buffer.from([0, 1, 2, 3, 4]))
    assert.equal(await persistence.execute({ ...binary('read', 'range-missing'), bytes: true, position: 0, length: 0 }), undefined)
    const empty = binary('write', 'range-empty', Buffer.alloc(0))
    await persistence.execute(empty)
    assert.deepEqual(Buffer.from(await persistence.execute({ ...empty, operation: 'read', bytes: true, position: 0, length: 0 })), Buffer.alloc(0))
    const otherScope = { ...request, seeds: { ...request.seeds, array: 'other-items' }, data: Buffer.from([90, 91]) }
    await persistence.execute(otherScope)
    assert.deepEqual(Buffer.from(await persistence.execute({ ...otherScope, operation: 'read', bytes: true, position: 1, length: 1 })),
        Buffer.from([91]))
    assert.deepEqual(Buffer.from(await persistence.execute({ ...request, operation: 'read', bytes: true, position: 1, length: 1 })),
        Buffer.from([1]))
    await persistence.idle()
    assert.deepEqual(Buffer.from(await persistence.execute({ ...request, operation: 'read', bytes: true, position: 1, length: 3 })),
        Buffer.from([1, 2, 3]))
})

test('binary read ranges reject invalid and unsafe positions or lengths', async t => {
    const { persistence } = await fixture(t)
    const request = { ...binary('read', 'range-validation'), bytes: true }
    for (const [key, value] of [
        ['position', -1], ['position', 1.5], ['position', Number.NaN], ['position', Number.POSITIVE_INFINITY],
        ['position', Number.MAX_SAFE_INTEGER + 1], ['position', null], ['position', '1'],
        ['length', -1], ['length', 1.5], ['length', Number.NaN], ['length', Number.POSITIVE_INFINITY],
        ['length', Number.MAX_SAFE_INTEGER + 1], ['length', null], ['length', '1']
    ]) {
        await assert.rejects(persistence.execute({ ...request, [key]: value }), /non-negative safe integer/,
            `${key}=${String(value)} must be rejected`)
    }
    await assert.rejects(persistence.execute({ ...request, bytes: false, position: 0 }), /raw binary read/)
    await persistence.idle()
})

test('superseding pending binary writes expose only the newest record range', async t => {
    const { persistence } = await fixture(t)
    const request = binary('write', 'range-replaced')
    await persistence.execute({ ...request, data: Buffer.from([1, 1, 1, 1]) })
    await persistence.execute({ ...request, data: Buffer.from([8, 9, 10, 11, 12]) })
    assert.deepEqual(Buffer.from(await persistence.execute({ ...request, operation: 'read', bytes: true, position: 1, length: 3 })),
        Buffer.from([9, 10, 11]))
    await persistence.idle()
    assert.deepEqual(Buffer.from(await persistence.execute({ ...request, operation: 'read', bytes: true, position: 2 })),
        Buffer.from([10, 11, 12]))
})

test('binary persistence writes are not published to external storage', async t => {
    const calls = []
    const { persistence } = await fixture(t)
    persistence.storage.execute = async request => { calls.push(request); return undefined }
    await persistence.execute(binary('write', 'internal-only', Uint8Array.from([1, 2, 3])))
    await persistence.idle()
    assert.deepEqual(calls, [])
})

test('external persistence providers receive optional binary range fields', async t => {
    const received = []
    const { persistence } = await fixture(t)
    persistence.storage.execute = async request => {
        received.push(request)
        return Uint8Array.from([3, 4])
    }
    const result = await persistence.execute({ ...binary('read', 'external-range'), bytes: true, position: 9, length: 2 })
    assert.deepEqual(Buffer.from(result), Buffer.from([3, 4]))
    assert.equal(received.length, 1)
    assert.equal(received[0].position, 9)
    assert.equal(received[0].length, 2)
    assert.equal(received[0].bytes, true)
    assert.equal(await persistence.execute({ ...binary('read', 'external-range'), bytes: true, localOnly: true }), undefined,
        'a partial provider result must not be cached as the full resource')
})
