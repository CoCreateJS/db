import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import DB from '../src/server/index.js'

class NativeStore {
    records = new Map()
    lists = []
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
        if (request.operation === 'write') { this.records.set(key, request.data); return { accepted: true } }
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
    const source = await database(sourcePath, { getStorages: async request => {
        calls.push({ organizationId: request.organizationId, storage: request.storage })
        return request.storage?.startsWith('archive') ? [provider] : []
    } })
    t.after(async () => { await source.trees.close(); await source.persistence?.idle() })
    const create = async organizationId => {
        const scope = { organizationId, storage: 'test', database: 'app', array: 'items' }
        const result = await source.execute({ ...scope, execute: 'object.create', object: { uuid: `leaf-${organizationId}`, value: organizationId } })
        assert.equal(result.success, true, result.error?.join('; '))
        return { scope, object: result.object[0] }
    }
    const one = await create('organization-a')
    await create('organization-b')

    // Export directly after CRUD acknowledgements; export must first drain persistence writes.
    const all = await source.execute({ execute: 'db.persistence.export', storage: 'archive' })
    assert.equal(all.success, true, all.error?.join('; '))
    assert.ok(all.data.count > 0)
    assert.ok(calls.some(call => call.organizationId === undefined && call.storage === 'archive'))
    assert.deepEqual(new Set(provider.records.values()).size > 0, true)
    assert.ok(calls.some(call => call.organizationId === undefined && call.storage === 'archive'))
    assert.ok([...provider.records.keys()].some(key => JSON.parse(key)[2] === 'leaf'))
    const structuralScopes = new Set([...provider.records.keys()].flatMap(key => {
        const [organizationId, seed, kind] = JSON.parse(key)
        return organizationId === 'organization-a' && (kind === 'root' || kind === 'branch') ? [seed] : []
    }))
    assert.ok(structuralScopes.has('organization-a/storage/sprout.json'), JSON.stringify([...structuralScopes]))
    assert.ok(structuralScopes.has('organization-a/test/database/sprout.json'), JSON.stringify([...structuralScopes]))
    assert.ok(structuralScopes.has('organization-a/test/app/array/sprout.json'), JSON.stringify([...structuralScopes]))
    assert.ok(structuralScopes.has('organization-a/test/app/items/sprout.json'), JSON.stringify([...structuralScopes]))

    // A second scoped export uses the same provider resolver with organizationId present.
    const single = await source.execute({ execute: 'db.persistence.export', organizationId: 'organization-a', storage: 'archive-single' })
    assert.equal(single.success, true, single.error?.join('; '))
    assert.ok(calls.some(call => call.organizationId === 'organization-a' && call.storage === 'archive-single'))
    assert.equal(single.data.count, all.data.count / 2, JSON.stringify({ single: single.data, all: all.data, lists: provider.lists }))

    const target = await database(targetPath, { getStorages: async request => request.storage === 'archive' ? [provider] : [] })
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
