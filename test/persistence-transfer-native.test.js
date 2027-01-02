import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import DB from '../src/server/index.js'

class NativeStore {
    records = new Map()
    lists = []
    writes = []
    key(resource) { return JSON.stringify([resource.organizationId, resource.seed, resource.kind, resource.uuid]) }
    async execute(request) {
        if (request.operation === 'list') {
            this.lists.push({ kind: request.kind, organizationId: request.organizationId, cursor: request.cursor, limit: request.limit })
            const values = new Set()
            for (const key of this.records.keys()) {
                const [organizationId, seed, kind, uuid] = JSON.parse(key)
                if (request.kind === 'organization' && kind === 'sprouts') values.add(organizationId)
                else if (request.kind === 'sprout' && kind === 'sprout' && organizationId === request.organizationId) values.add(uuid)
                else if (kind === request.kind && organizationId === request.organizationId && seed === request.seed) values.add(uuid)
            }
            const all = [...values], offset = request.cursor ?? 0, items = all.slice(offset, offset + (request.limit ?? all.length))
            return request.limit === undefined ? all : { items, ...(offset + items.length < all.length ? { nextCursor: offset + items.length } : {}) }
        }
        const key = this.key(request)
        if (request.operation === 'read') return this.records.get(key)
        if (request.operation === 'write') {
            this.writes.push(request)
            this.records.set(key, request.data)
            return { accepted: true }
        }
        if (request.operation === 'delete') { this.records.delete(key); return { accepted: true } }
    }
}

async function database(path, options = {}, server = {}) {
    return DB.init(server, { prompt: false, config: { persistence: { path } }, ...options })
}

test('filesystem export/import covers whole DB, organization scope, provider pages and native contents', async t => {
    const root = await mkdtemp(join(tmpdir(), 'db-native-transfer-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const sourcePath = join(root, 'source'), targetPath = join(root, 'target')
    const provider = new NativeStore(), calls = []
    const source = await database(sourcePath)
    source.persistence.storage.execute = async request => {
        calls.push({ organizationId: request.organizationId, storage: request.storage })
        return request.storage?.startsWith('archive') ? provider.execute(request) : undefined
    }
    t.after(async () => { await source.trees.close(); await source.persistence?.idle() })
    const create = async (organizationId, array = 'items', fields = {}) => {
        const scope = { organizationId, storage: 'test', database: 'app', array }
        const result = await source.execute({ ...scope, execute: 'object.create', object: {
            uuid: `leaf-${organizationId}-${array}`,
            value: organizationId,
            ...structuredClone(fields)
        } })
        assert.equal(result.success, true, result.error?.join('; '))
        return { scope, object: result.object[0] }
    }
    const binaryFields = {
        src: { $binary: 0 }, nested: { copies: [{ src: { $binary: 0 } }, { src: { $binary: 0 } }] },
        empty: { $binary: 1 }, other: { $binary: 2 },
        $binary: [Uint8Array.from([0, 7, 255, 9]), new Uint8Array(), Uint8Array.from([31, 32])]
    }
    const one = await create('organization-a', 'items', binaryFields)
    const two = await create('organization-b', 'items', binaryFields)
    const otherArray = await create('organization-a', 'other-items', binaryFields)
    await create('organization-a', 'plain-items')

    // Export directly after CRUD acknowledgements; export must first drain persistence writes.
    const all = await source.execute({ execute: 'db.persistence.export', storage: 'archive' })
    assert.equal(all.success, true, all.error?.join('; '))
    assert.ok(all.data.count > 0)
    assert.ok(calls.some(call => call.organizationId === 'organization-a' && call.storage === 'archive'))
    assert.deepEqual(new Set(provider.records.values()).size > 0, true)
    assert.ok(calls.some(call => call.organizationId === 'organization-a' && call.storage === 'archive'))
    assert.ok([...provider.records.keys()].some(key => JSON.parse(key)[2] === 'leaf'))
    const exportedBinaries = [...provider.records.entries()].filter(([key]) => JSON.parse(key)[2] === 'binary')
    assert.equal(exportedBinaries.length, 9, 'three resources transfer for each binary-bearing Leaf')
    for (const leaf of [one, two, otherArray]) {
        const key = provider.key({ organizationId: leaf.scope.organizationId,
            seed: `${leaf.scope.organizationId}/${leaf.scope.storage}/${leaf.scope.database}/${leaf.scope.array}/sprout.json`,
            kind: 'leaf', uuid: leaf.object.uuid })
        const index = [...provider.records.keys()].indexOf(key)
        const binaryKeys = [...provider.records.keys()].filter(candidate => {
            const [organizationId, seed, kind] = JSON.parse(candidate)
            return organizationId === leaf.scope.organizationId && seed === `${leaf.scope.organizationId}/${leaf.scope.storage}/${leaf.scope.database}/${leaf.scope.array}/sprout.json` && kind === 'binary'
        })
        assert.equal(binaryKeys.length, 3)
        const transferredBytes = binaryKeys.map(candidate => {
            const data = provider.records.get(candidate)
            assert.ok(Buffer.isBuffer(data) || data instanceof Uint8Array, 'binary payload stays raw bytes')
            return [...data]
        }).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
        assert.deepEqual(transferredBytes, [[], [0, 7, 255, 9], [31, 32]])
        assert.ok(binaryKeys.every(candidate => [...provider.records.keys()].indexOf(candidate) < index),
            'referenced binary writes precede the dependent Leaf write')
    }
    const structuralScopes = new Set([...provider.records.keys()].flatMap(key => {
        const [organizationId, seed, kind] = JSON.parse(key)
        return organizationId === 'organization-a' && (kind === 'root' || kind === 'branch') ? [seed] : []
    }))
    assert.ok(structuralScopes.has('organization-a/storage/sprout.json'), JSON.stringify([...structuralScopes]))
    assert.ok(structuralScopes.has('organization-a/test/database/sprout.json'), JSON.stringify([...structuralScopes]))
    assert.ok(structuralScopes.has('organization-a/test/app/array/sprout.json'), JSON.stringify([...structuralScopes]))
    assert.ok(structuralScopes.has('organization-a/test/app/items/sprout.json'), JSON.stringify([...structuralScopes]))

    // A second scoped export uses the same provider resolver with organizationId present.
    provider.writes = []
    const single = await source.execute({ execute: 'db.persistence.export', organizationId: 'organization-a', storage: 'archive-single' })
    assert.equal(single.success, true, single.error?.join('; '))
    assert.ok(calls.some(call => call.organizationId === 'organization-a' && call.storage === 'archive-single'))
    assert.equal(single.data.count, provider.writes.length)
    assert.ok(provider.writes.every(resource => resource.organizationId === 'organization-a'))

    const target = await database(targetPath)
    target.persistence.storage.execute = request => provider.execute(request)
    t.after(async () => { await target.trees.close(); await target.persistence?.idle() })
    const imported = await target.execute({ execute: 'db.persistence.import', storage: 'archive' })
    assert.equal(imported.success, true, imported.error?.join('; '))
    assert.equal(imported.data.count, all.data.count)
    const objectScope = { storage: 'test', database: 'app', array: 'items' }
    const objectSeed = 'organization-a/test/app/items/sprout.json'
    const rawSource = await source.execute({ execute: 'db.persistence.read', organizationId: 'organization-a', kind: 'leaf', seed: objectSeed, seeds: objectScope, uuid: one.object.uuid })
    const rawTarget = await target.execute({ execute: 'db.persistence.read', organizationId: 'organization-a', kind: 'leaf', seed: objectSeed, seeds: objectScope, uuid: one.object.uuid })
    assert.equal(rawTarget.data, rawSource.data)

    assert.equal(JSON.parse(rawTarget.data).object.uuid, one.object.uuid)

    const sourceObject = JSON.parse(rawSource.data).object
    const publicBinaryRead = await source.execute({ execute: 'db.persistence.read', organizationId: 'organization-a', kind: 'binary',
        seeds: objectScope, uuid: sourceObject.src.$binary, bytes: true })
    assert.equal(publicBinaryRead.success, true, publicBinaryRead.error?.join('; '))
    assert.deepEqual([...publicBinaryRead.data], [0, 7, 255, 9])

    const remoteTargetPath = join(root, 'remote-target')
    const remoteTarget = await database(remoteTargetPath, {}, { send: async request => source.execute(request) })
    t.after(async () => { await remoteTarget.trees.close(); await remoteTarget.persistence?.idle() })
    const remoteImport = await remoteTarget.execute({ execute: 'db.persistence.import', server: 'source' })
    assert.equal(remoteImport.success, true, remoteImport.error?.join('; '))
    const remoteBinary = await remoteTarget.persistence.execute({ operation: 'read', organizationId: 'organization-a',
        kind: 'binary', seeds: objectScope, uuid: sourceObject.src.$binary, bytes: true })
    assert.deepEqual([...remoteBinary], [0, 7, 255, 9])

    const syncTargetPath = join(root, 'sync-target')
    const syncTarget = await database(syncTargetPath)
    syncTarget.persistence.storage.execute = request => provider.execute(request)
    t.after(async () => { await syncTarget.trees.close(); await syncTarget.persistence?.idle() })
    const synchronized = await syncTarget.execute({ execute: 'db.persistence.sync', storage: 'archive' })
    assert.equal(synchronized.success, true, synchronized.error?.join('; '))
    await syncTarget.persistence.idle()
    const syncAddress = { organizationId: 'organization-a', seeds: objectScope, uuid: sourceObject.src.$binary }
    const synchronizedBytes = await syncTarget.persistence.execute({ operation: 'read', kind: 'binary', ...syncAddress, bytes: true })
    assert.deepEqual([...synchronizedBytes], [0, 7, 255, 9])
    await syncTarget.trees.close()
    await syncTarget.persistence.idle()
    const restartedSyncTarget = await database(syncTargetPath)
    t.after(async () => { await restartedSyncTarget.trees.close(); await restartedSyncTarget.persistence?.idle() })
    const recoveredBytes = await restartedSyncTarget.persistence.execute({ operation: 'read', kind: 'binary', ...syncAddress, bytes: true })
    assert.deepEqual([...recoveredBytes], [0, 7, 255, 9])

    for (const fixture of [one, two, otherArray]) {
        const seed = `${fixture.scope.organizationId}/${fixture.scope.storage}/${fixture.scope.database}/${fixture.scope.array}/sprout.json`
        const stored = await target.execute({ execute: 'db.persistence.read', ...fixture.scope, kind: 'leaf', seed,
            seeds: { storage: fixture.scope.storage, database: fixture.scope.database, array: fixture.scope.array },
            uuid: fixture.object.uuid })
        assert.equal(stored.success, true, stored.error?.join('; '))
        const object = JSON.parse(stored.data).object
        assert.equal(object.nested.copies[0].src.$binary, object.nested.copies[1].src.$binary)
        const expected = new Map([[object.src.$binary, [0, 7, 255, 9]], [object.empty.$binary, []], [object.other.$binary, [31, 32]]])
        for (const [uuid, bytes] of expected) {
            const resource = await target.persistence.execute({ operation: 'read', ...fixture.scope, kind: 'binary',
                seeds: { storage: fixture.scope.storage, database: fixture.scope.database, array: fixture.scope.array }, uuid, bytes: true })
            assert.ok(resource instanceof Uint8Array)
            assert.deepEqual([...resource], bytes)
        }
    }

    await target.trees.close()
    await target.persistence.idle()
    const restartedTarget = await database(targetPath)
    restartedTarget.persistence.storage.execute = request => provider.execute(request)
    t.after(async () => { await restartedTarget.trees.close(); await restartedTarget.persistence?.idle() })
    const coldSeed = `${one.scope.organizationId}/${one.scope.storage}/${one.scope.database}/${one.scope.array}/sprout.json`
    const cold = await restartedTarget.execute({ execute: 'db.persistence.read', ...one.scope, kind: 'leaf', seed: coldSeed,
        seeds: { storage: one.scope.storage, database: one.scope.database, array: one.scope.array }, uuid: one.object.uuid })
    assert.equal(cold.success, true, cold.error?.join('; '))
    const coldObject = JSON.parse(cold.data).object
    const coldBinary = await restartedTarget.persistence.execute({ operation: 'read', ...one.scope, kind: 'binary',
        seeds: { storage: one.scope.storage, database: one.scope.database, array: one.scope.array }, uuid: coldObject.src.$binary, bytes: true })
    assert.ok(coldBinary instanceof Uint8Array)
    assert.deepEqual([...coldBinary], [0, 7, 255, 9])
})

test('persistence list supports organization pages through the public and remote DB API', async t => {
    const root = await mkdtemp(join(tmpdir(), 'db-native-list-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const source = await database(join(root, 'source'))
    t.after(async () => { await source.trees.close(); await source.persistence?.idle() })
    for (const organizationId of ['org-one', 'org-two', 'org-three']) {
        const result = await source.execute({ organizationId, storage: 's', database: 'd', array: 'a', execute: 'object.create', object: { value: 1 } })
        assert.equal(result.success, true, result.error?.join('; '))
    }
    await source.trees.close()
    await source.persistence.idle()
    const first = await source.execute({ execute: 'db.persistence.list', kind: 'organization', limit: 2 })
    assert.equal(first.success, true, first.error?.join('; '))
    assert.equal(first.data.items.length, 2)
    assert.equal(typeof first.data.nextCursor, 'number')
    const second = await source.execute({ execute: 'db.persistence.list', kind: 'organization', cursor: first.data.nextCursor, limit: 2 })
    assert.equal(second.success, true, second.error?.join('; '))
    assert.equal(second.data.items.length, 1)
    assert.deepEqual(new Set([...first.data.items, ...second.data.items]), new Set(['org-one', 'org-two', 'org-three']))

    let remoteCalls = 0
    const remoteServer = { async send(request) { remoteCalls++; return source.execute(request) } }
    const target = await database(join(root, 'remote-target'), {}, remoteServer)
    t.after(async () => { await target.trees.close(); await target.persistence?.idle() })
    const transfer = await target.execute({ execute: 'db.persistence.import', server: 'source' })
    assert.equal(transfer.success, true, transfer.error?.join('; '))
    assert.equal(remoteCalls > 0, true)
    assert.equal(transfer.data.count > 0, true)
})

test('import and export expose organization scope only; sync retains seed scope', async () => {
    const { default: DB } = await import('../src/server/index.js')
    const db = await DB.init({}, { prompt: false, persistence: { async execute() { return [] }, async idle() {} } })
    try {
        const invalid = await db.execute({ execute: 'db.persistence.export', organizationId: 'org', seed: 'tree', storage: 'none' })
        assert.equal(invalid.success, false)
        assert.match(invalid.error.join('; '), /organizationId scope only/)
    } finally { await db.trees.close(); await db.persistence?.idle() }
})
