import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applicationResponse, readObjectBinaries } from '../src/server/trees/binary.js'
import { init, persistencePath } from '../src/server/persistence/index.js'
import { MemoryDisk } from '../test-support/memory-disk.mjs'

const scope = { organizationId: 'binary-read-org', seeds: { storage: 'development', database: 'app', array: 'items' } }
const request = (operation, uuid, data) => ({ operation, kind: 'binary', ...scope, uuid,
    ...(data === undefined ? {} : { data }) })

test('reads selected nested resources once and reconstructs repeated references with exact views', async () => {
    const disk = new MemoryDisk()
    const reads = []
    const persistence = { execute(value) {
        if (value.kind === 'binary' && value.operation === 'read') reads.push(structuredClone(value))
        return disk.execute(value)
    } }
    const backing = Buffer.from([90, 1, 2, 3, 91])
    const selected = backing.subarray(1, 4)
    const empty = new Uint8Array(0)
    await disk.execute(request('write', 'first-resource', selected))
    await disk.execute(request('write', 'empty-resource', empty))
    await disk.execute(request('write', 'omitted-resource', Uint8Array.from([7])))
    const resident = { uuid: 'read-leaf', files: [{ preview: { $binary: 'first-resource' } },
        { attachments: [{ src: { $binary: 'first-resource' } }, { src: { $binary: 'empty-resource' } }] }] }

    const normalized = await readObjectBinaries(resident, persistence, scope)
    const response = applicationResponse(resident, normalized)
    assert.deepEqual(reads.map(value => value.uuid), ['first-resource', 'empty-resource'])
    for (const value of reads) assert.deepEqual(value, { operation: 'read', kind: 'binary', ...scope,
        uuid: value.uuid, bytes: true })
    assert.deepEqual(response.files.map(file => file.preview?.$binary ?? file.attachments?.map(item => item.src.$binary)),
        [0, [0, 1]])
    assert.deepEqual(response.$binary, [selected, empty])
    assert.equal(response.$binary[0], selected)
    assert.equal(response.$binary[0].buffer, backing.buffer)
    assert.equal(response.$binary[0].byteOffset, selected.byteOffset)
    assert.equal(response.$binary[0].byteLength, selected.byteLength)
    assert.equal(response.$binary[1], empty)
    assert.equal(resident.files[0].preview.$binary, 'first-resource')
})

test('metadata-only and omitted resources cause no persistence reads or descriptor allocation', async () => {
    let reads = 0
    const result = await readObjectBinaries({ label: 'plain metadata', files: ['ordinary string'] }, {
        execute() { reads++; throw new Error('unexpected read') }
    })
    assert.equal(result, undefined)
    assert.equal(reads, 0)
})

test('organization and owning array scopes independently address identical resource UUIDs', async () => {
    const disk = new MemoryDisk()
    const firstScope = scope
    const secondScope = { organizationId: 'other-org', seeds: { storage: 'production', database: 'other-app', array: 'other-items' } }
    await disk.execute(request('write', 'shared-uuid', Uint8Array.from([1])))
    await disk.execute({ operation: 'write', kind: 'binary', ...secondScope, uuid: 'shared-uuid', data: Uint8Array.from([2]) })

    const first = await readObjectBinaries({ src: { $binary: 'shared-uuid' } }, disk, firstScope)
    const second = await readObjectBinaries({ src: { $binary: 'shared-uuid' } }, disk, secondScope)
    assert.deepEqual([...applicationResponse({ src: { $binary: 'shared-uuid' } }, first).$binary[0]], [1])
    assert.deepEqual([...applicationResponse({ src: { $binary: 'shared-uuid' } }, second).$binary[0]], [2])
})

test('missing, invalid, rejected, and thrown reads fail without returning partial descriptors', async () => {
    const object = { first: { $binary: 'first' }, second: { $binary: 'second' } }
    const scopeOnly = { ...scope, seeds: { ...scope.seeds } }
    await assert.rejects(readObjectBinaries({ src: { $binary: 'missing' } }, new MemoryDisk(), scopeOnly),
        /Missing binary resource: missing/)
    await assert.rejects(readObjectBinaries(object, { async execute(value) {
        return value.uuid === 'first' ? Uint8Array.from([1]) : undefined
    } }, scopeOnly), /Missing binary resource: second/)
    await assert.rejects(readObjectBinaries({ src: { $binary: 'invalid' } }, {
        execute: async () => 'not bytes'
    }, scopeOnly), /Invalid binary resource: invalid/)
    await assert.rejects(readObjectBinaries({ src: { $binary: 'invalid-view' } }, {
        execute: async () => new ArrayBuffer(1)
    }, scopeOnly), /Invalid binary resource: invalid-view/)
    if (typeof SharedArrayBuffer !== 'undefined') await assert.rejects(readObjectBinaries({ src: { $binary: 'shared' } }, {
        execute: async () => new Uint8Array(new SharedArrayBuffer(1))
    }, scopeOnly), /Invalid binary resource: shared/)
    const failure = new Error('persistence read rejected')
    await assert.rejects(readObjectBinaries({ src: { $binary: 'failure' } }, {
        execute: () => Promise.reject(failure)
    }, scopeOnly), error => error === failure)
    await assert.rejects(readObjectBinaries({ src: { $binary: 'failure' } }, {
        execute() { throw failure }
    }, scopeOnly), error => error === failure)

    const reads = []
    const partialFailure = new Error('second resource failed')
    await assert.rejects(readObjectBinaries(object, { async execute(value) {
        reads.push(value.uuid)
        if (value.uuid === 'second') throw partialFailure
        return Uint8Array.from([1])
    } }, scopeOnly), error => error === partialFailure)
    assert.equal(reads.length, 2)
})

test('managed reads work from pending oplogs, after drain, and after cold restart', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-binary-read-'))
    let persistence = await init({ directory, onError: error => { throw error } })
    t.after(async () => {
        await persistence.idle()
        await rm(directory, { recursive: true, force: true })
    })
    const backing = Uint8Array.from([88, 4, 5, 6, 89])
    const view = backing.subarray(1, 4)
    await persistence.execute(request('write', 'pending-resource', view))

    const object = { nested: [{ src: { $binary: 'pending-resource' } }] }
    const pending = await readObjectBinaries(object, persistence, scope)
    assert.deepEqual([...applicationResponse(object, pending).$binary[0]], [4, 5, 6])
    await persistence.idle()
    const path = persistencePath(request('read', 'pending-resource'))
    assert.deepEqual(await readFile(join(directory, path)), Buffer.from([4, 5, 6]))
    const drained = await readObjectBinaries(object, persistence, scope)
    assert.deepEqual([...applicationResponse(object, drained).$binary[0]], [4, 5, 6])

    persistence = await init({ directory, onError: error => { throw error } })
    const recovered = await readObjectBinaries(object, persistence, scope)
    const response = applicationResponse(object, recovered)
    assert.deepEqual([...response.$binary[0]], [4, 5, 6])
    assert.equal(Object.hasOwn(response.nested[0].src, '$binary'), true)
    assert.equal(response.nested[0].src.$binary, 0)
    assert.equal(response.$binary[0].byteLength, view.byteLength)
})
