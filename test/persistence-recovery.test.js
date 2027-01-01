import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { init, persistencePath } from '../src/server/persistence/index.js'
import { initDisk } from '../src/server/persistence/disk.js'

const directoryRequest = { operation: 'list', kind: 'sprout', organizationId: 'recovery-org',
    seeds: { storage: 'storage', database: 'app', array: 'items' } }
const workerDirectory = (root, workerId) => join(root, persistencePath(directoryRequest), 'log', String(workerId))
const leaf = (uuid, operation, data) => ({ operation, kind: 'leaf', organizationId: 'recovery-org',
    seed: 'recovery-org/storage/app/items/sprout.json', seeds: directoryRequest.seeds, uuid,
    ...(data === undefined ? {} : { data }) })

function encode(request) {
    const { data, ...metadataValue } = request
    const metadata = Buffer.from(JSON.stringify(metadataValue)), payload = Buffer.from(data ?? '')
    const header = Buffer.alloc(9)
    header.writeUInt32LE(metadata.length, 1)
    header.writeUInt32LE(payload.length, 5)
    return Buffer.concat([header, metadata, payload])
}

async function writeLogs(root, workerId, groups) {
    const directory = workerDirectory(root, workerId)
    await mkdir(directory, { recursive: true })
    for (const [name, requests] of Object.entries(groups))
        await writeFile(join(directory, name), Buffer.concat(requests.map(encode)))
    return directory
}

test('recovery applies newest records across process, stage, and incoming logs', async t => {
    const root = await mkdtemp(join(tmpdir(), 'cocreate-recovery-supersession-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const logs = await writeLogs(root, 0, {
        process: [leaf('a', 'write', 'old-a'), leaf('b', 'write', 'old-b')],
        stage: [leaf('a', 'delete'), leaf('b', 'write', 'stage-b')],
        incoming: [leaf('a', 'write', 'new-a'), leaf('b', 'delete')]
    })

    const persistence = await init({ directory: root, onError: error => { throw error } })
    assert.equal(await persistence.execute(leaf('a', 'read')), 'new-a')
    assert.equal(await persistence.execute(leaf('b', 'read')), undefined)
    await persistence.idle()
    for (const name of ['process', 'stage', 'incoming'])
        assert.equal((await readFile(join(logs, name))).length, 0)
})

test('recovery repairs interrupted invalidation before replaying an older delete', async t => {
    const root = await mkdtemp(join(tmpdir(), 'cocreate-recovery-interrupted-invalidation-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const logs = await writeLogs(root, 0, {
        incoming: [leaf('same-path', 'delete'), leaf('same-path', 'write', '{"newer":true}')]
    })

    const persistence = await init({ directory: root, onError: error => { throw error } })
    assert.equal(await persistence.execute(leaf('same-path', 'read')), '{"newer":true}')
    await persistence.idle()
    assert.equal((await readFile(join(logs, 'incoming'))).length, 0)
    const restarted = await init({ directory: root, onError: error => { throw error } })
    assert.equal(await restarted.execute(leaf('same-path', 'read')), '{"newer":true}')
})

test('superseded Leaf cleanup cannot delete a binary referenced by a newer Leaf', async t => {
    const root = await mkdtemp(join(tmpdir(), 'cocreate-recovery-obsolete-cleanup-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const binaryRequest = { operation: 'write', kind: 'binary', organizationId: 'recovery-org',
        seeds: directoryRequest.seeds, uuid: 'surviving-resource' }
    const leafRequest = leaf('superseded-delete', 'write', '{"object":{"uuid":"superseded-delete","src":{"$binary":"surviving-resource"}}}')
    const binaryPath = join(root, persistencePath(binaryRequest))
    const leafPath = join(root, persistencePath(leafRequest))
    await mkdir(dirname(binaryPath), { recursive: true })
    await mkdir(dirname(leafPath), { recursive: true })
    await writeFile(binaryPath, Uint8Array.from([5, 6, 7]))
    await writeFile(leafPath, '{"object":{"uuid":"superseded-delete","src":{"$binary":"old"}}}')
    await writeLogs(root, 0, { incoming: [
        { ...leaf('superseded-delete', 'delete'), binaryDeletes: ['surviving-resource'] },
        { ...leafRequest, data: '{"object":{"uuid":"superseded-delete","src":{"$binary":"surviving-resource"},"current":true}}' }
    ] })

    const persistence = await init({ directory: root, onError: error => { throw error } })
    assert.match(await readFile(leafPath, 'utf8'), /"current":true/)
    assert.deepEqual(await readFile(binaryPath), Buffer.from([5, 6, 7]))
    await persistence.idle()
})

test('recovery preserves raw file and binary resource bytes', async t => {
    const root = await mkdtemp(join(tmpdir(), 'cocreate-recovery-raw-resources-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const file = { operation: 'write', kind: 'file', organizationId: 'recovery-org',
        seeds: directoryRequest.seeds, path: 'raw/data.bin', data: Uint8Array.from([1, 2, 3, 4]) }
    const binary = { operation: 'write', kind: 'binary', organizationId: 'recovery-org',
        seeds: directoryRequest.seeds, uuid: 'recovered-binary', data: Uint8Array.from([9, 8, 7]) }
    const logs = join(root, 'recovery-logs')
    await writeLogs(logs, 0, { incoming: [file, binary] })

    const disk = await initDisk({ directory: root, workerId: 0, onError: error => { throw error } }, () => {})
    await disk.recoverDirectory(join(logs, persistencePath(directoryRequest), 'log'))
    assert.deepEqual(Buffer.from(await disk.physical({ ...file, operation: 'read', bytes: true })), Buffer.from(file.data))
    assert.deepEqual(Buffer.from(await disk.physical({ ...binary, operation: 'read', bytes: true })), Buffer.from(binary.data))
})

test('failed latest recovery retains logs and a subsequent recovery succeeds', async t => {
    const root = await mkdtemp(join(tmpdir(), 'cocreate-recovery-failed-latest-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const logs = await writeLogs(root, 0, {
        process: [leaf('retry', 'write', 'old')],
        incoming: [leaf('retry', 'write', 'latest')]
    })
    const target = join(root, persistencePath(leaf('retry', 'read')))
    await mkdir(target, { recursive: true })

    await assert.rejects(init({ directory: root, onError() {} }))
    for (const name of ['process', 'incoming']) assert.ok((await stat(join(logs, name))).size > 0)
    await rm(target, { recursive: true, force: true })

    const recovered = await init({ directory: root, onError: error => { throw error } })
    assert.equal(await recovered.execute(leaf('retry', 'read')), 'latest')
    await recovered.idle()
    for (const name of ['process', 'incoming']) assert.equal((await readFile(join(logs, name))).length, 0)
})

test('worker recovery remains isolated to its own log directory', async t => {
    const root = await mkdtemp(join(tmpdir(), 'cocreate-recovery-worker-isolation-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const workerOne = await writeLogs(root, 1, { incoming: [leaf('worker-one', 'write', 'one')] })
    const workerTwo = await writeLogs(root, 2, { incoming: [leaf('worker-two', 'write', 'two')] })

    const one = await init({ directory: root, workerId: 1, onError: error => { throw error } })
    assert.equal(await one.execute(leaf('worker-one', 'read')), 'one')
    assert.equal((await readFile(join(workerTwo, 'incoming'))).length > 0, true)
    assert.equal((await readFile(join(workerOne, 'incoming'))).length, 0)

    const primary = await init({ directory: root, workerId: 0, onError: error => { throw error } })
    assert.equal(await primary.execute(leaf('worker-two', 'read')), 'two')
    assert.equal((await readFile(join(workerTwo, 'incoming'))).length, 0)
})
