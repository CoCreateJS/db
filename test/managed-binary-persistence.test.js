import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { init, persistencePath } from '../src/server/persistence/index.js'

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

test('binary persistence writes are not published to external storage', async t => {
    const calls = []
    const { persistence } = await fixture(t, { getStorages: async request => { calls.push(request); return [] } })
    await persistence.execute(binary('write', 'internal-only', Uint8Array.from([1, 2, 3])))
    await persistence.idle()
    assert.deepEqual(calls, [])
})
