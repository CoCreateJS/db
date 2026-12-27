import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { init, persistencePath } from '../src/server/persistence/index.js'
import DB from '../src/server/index.js'
import { databaseRuntimes } from '../src/server/context.js'

async function fixture(t, options = {}) {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-persistence-'))
    const persistence = await init({ directory, onError: error => { throw error }, ...options })
    t.after(async () => { await persistence.idle(); await rm(directory, { recursive: true, force: true }) })
    return { directory, persistence }
}

const leaf = (operation, data) => ({ operation, kind: 'leaf', organizationId: 'org', seed: 'tree', uuid: 'leaf', ...(data === undefined ? {} : { data }) })

test('canonical structural addresses preserve scope and exact field paths', () => {
    const scope = { organizationId: 'org', seeds: { storage: 'production', database: 'app', array: 'contacts' } }
    const address = (kind, uuid, key) => persistencePath({ operation: 'write', kind, uuid, key, ...scope })
    assert.equal(persistencePath({ operation: 'write', kind: 'sprouts', organizationId: 'org', uuid: 'org' }), 'org/sprouts.json')
    assert.equal(address('sprout'), 'org/production/app/contacts/sprout.json')
    assert.equal(address('root', 0, 'profile.name'), 'org/production/app/contacts/roots/profile%2Ename/0.json')
    assert.equal(address('branch', 0, 'profile.name'), 'org/production/app/contacts/branches/profile%2Ename/0.json')
    assert.equal(address('root', 12, 'items[3].name'), 'org/production/app/contacts/roots/items%5B3%5D%2Ename/12.json')
    assert.equal(address('branch', 5, 'meta/% key?'), 'org/production/app/contacts/branches/meta%2F%25%20key%3F/5.json')
    assert.equal(address('root', 2, 'café.🌊'), 'org/production/app/contacts/roots/caf%C3%A9%2E%F0%9F%8C%8A/2.json')
    assert.equal(persistencePath({ operation: 'list', kind: 'branch', key: 'items[3].name', ...scope }),
        'org/production/app/contacts/branches/items%5B3%5D%2Ename')
    assert.equal(persistencePath({ operation: 'write', kind: 'leaf', uuid: '01234567-89ab-cdef-0123-456789abcdef', ...scope }),
        'org/production/app/contacts/leaves/30313233343536372d383961622d636465662d303132332d343536373839616263646566.json')
    assert.notEqual(persistencePath({ operation: 'write', kind: 'root', uuid: 0, key: 'name', ...scope }),
        persistencePath({ operation: 'write', kind: 'branch', uuid: 0, key: 'name', ...scope }))
    assert.notEqual(persistencePath({ operation: 'write', kind: 'root', uuid: 0, key: 'name', ...scope }),
        persistencePath({ operation: 'write', kind: 'root', uuid: 0, key: 'name', ...scope, seeds: { ...scope.seeds, array: 'other' } }))
    assert.throws(() => address('root', -1, 'name'), /non-negative integer id/)
    assert.throws(() => address('branch', 1.5, 'name'), /non-negative integer id/)
    assert.throws(() => address('root', 0, '.'.repeat(86)), /exceeds 255 encoded bytes/)
})

test('canonical structural listings return integer Root and Branch identities', async t => {
    const { persistence } = await fixture(t)
    const scope = { organizationId: 'org', seeds: { storage: 'production', database: 'app', array: 'contacts' } }
    const root = { operation: 'write', kind: 'root', uuid: 0, key: 'profile.name', ...scope, data: '{"kind":"root"}' }
    const branch = { operation: 'write', kind: 'branch', uuid: 0, key: 'profile.name', ...scope, data: '{"kind":"branch"}' }
    const otherScope = { ...scope, seeds: { ...scope.seeds, array: 'other' } }
    const otherRoot = { ...root, ...otherScope, data: '{"kind":"other-root"}' }
    await persistence.execute(root)
    await persistence.execute(branch)
    await persistence.execute(otherRoot)
    await persistence.idle()
    assert.deepEqual(await persistence.execute({ operation: 'list', kind: 'root', key: 'profile.name', ...scope }), [0])
    assert.deepEqual(await persistence.execute({ operation: 'list', kind: 'branch', key: 'profile.name', ...scope }), [0])
    assert.equal(await persistence.execute({ ...root, operation: 'read' }), root.data)
    assert.equal(await persistence.execute({ ...branch, operation: 'read' }), branch.data)
    assert.equal(await persistence.execute({ ...otherRoot, operation: 'read' }), otherRoot.data)
})


test('fresh organizations persist Sprouts and restore them without changing the logical Seeds API', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-sprout-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const scope = { organizationId: 'sprout-org', storage: 'test', database: 'app', array: 'items' }
    const start = async () => {
        const db = await DB.init({}, { prompt: false, config: { persistence: { path: directory } } })
        return { db, runtime: databaseRuntimes.get(db) }
    }
    let { db, runtime } = await start()
    const organization = await db.organizations.get(scope.organizationId)
    const logicalSeeds = organization.db.seeds.get()
    assert.ok(logicalSeeds.storage?.uuid)
    assert.equal(logicalSeeds.array.parent, logicalSeeds.database.uuid)
    const created = await db.execute({ ...scope, execute: 'object.create', object: { uuid: 'sprout-leaf', value: 'persisted' } })
    assert.equal(created.success, true, created.error?.join('; '))
    await runtime.persistence.idle()
    const exists = async path => { try { await readFile(path); return true } catch (error) { if (error.code === 'ENOENT') return false; throw error } }
    assert.equal(await exists(join(directory, scope.organizationId, 'sprouts.json')), true)
    assert.equal(await exists(join(directory, scope.organizationId, created.object[0].parent, 'sprout.json')), true)
    assert.equal(await exists(join(directory, scope.organizationId, 'seeds.json')), false)
    assert.equal(await exists(join(directory, scope.organizationId, created.object[0].parent, 'seed.json')), false)
    await runtime.trees.close()

    ;({ db, runtime } = await start())
    try {
        const restored = await db.execute({ ...scope, execute: 'object.read', object: { uuid: 'sprout-leaf' } })
        assert.equal(restored.success, true, restored.error?.join('; '))
        assert.equal(restored.object[0].value, 'persisted')
        const organizationAfterRestart = await db.organizations.get(scope.organizationId)
        assert.deepEqual(organizationAfterRestart.db.seeds.get(), logicalSeeds)
    } finally { await runtime.trees.close() }
})

test('standalone persistence exposes only execute and idle and drains latest CRUD state', async t => {
    const { persistence } = await fixture(t)
    assert.deepEqual(Object.keys(persistence).sort(), ['execute', 'idle'])
    const writes = Array.from({ length: 12 }, (_, index) => persistence.execute(leaf('write', JSON.stringify({ index }))))
    await Promise.all(writes)
    assert.deepEqual(JSON.parse(await persistence.execute(leaf('read'))), { index: 11 })
    await persistence.execute(leaf('delete'))
    assert.equal(await persistence.execute(leaf('read')), undefined)
    await persistence.idle()
    assert.equal(await persistence.execute(leaf('has')), false)
})

test('external writes receive data only after local materialization and default storage resolution is empty', async t => {
    const calls = []
    const target = { async execute(request) { calls.push(request); return true } }
    const { persistence } = await fixture(t, { getStorages: async request => request.organizationId === 'org' ? [target] : [] })
    await persistence.execute(leaf('write', 'confirmed'))
    await persistence.idle()
    assert.ok(calls.some(request => request.operation === 'write' && request.data?.toString() === 'confirmed'))
})


test('external storage receives both Sprout kinds and unchanged identities', async t => {
    const writes = []
    const target = { async execute(request) { if (request.operation === 'write') writes.push(request); return true } }
    const { persistence } = await fixture(t, { getStorages: async request => request.organizationId === 'org' ? [target] : [] })
    for (const kind of ['sprouts', 'sprout']) {
        const uuid = kind === 'sprouts' ? 'org' : 'tree'
        await persistence.execute({ operation: 'write', kind, organizationId: 'org', seed: kind === 'sprouts' ? 'org' : 'tree', uuid, data: JSON.stringify({ uuid }) })
    }
    await persistence.idle()
    assert.deepEqual(writes.map(({ kind, uuid }) => [kind, uuid]), [['sprouts', 'org'], ['sprout', 'tree']])
})

test('legacy getTargets configuration is ignored', async t => {
    const calls = []
    const target = { async execute(request) { calls.push(request); return true } }
    const { persistence } = await fixture(t, { getTargets: async () => [target] })
    await persistence.execute(leaf('write', 'local-only'))
    await persistence.idle()
    assert.deepEqual(calls, [])
})

test('stale external reads cannot overwrite a newer local mutation', async t => {
    let resolveRemote
    const remote = new Promise(resolve => { resolveRemote = resolve })
    const target = { execute: async request => request.operation === 'read' ? remote : true }
    const { persistence } = await fixture(t, { getStorages: async () => [target] })
    const staleRead = persistence.execute(leaf('read'))
    await new Promise(resolve => setTimeout(resolve, 5))
    await persistence.execute(leaf('write', 'new-local'))
    resolveRemote('stale-remote')
    assert.equal(await staleRead, 'new-local')
    assert.equal(await persistence.execute(leaf('read')), 'new-local')
})

test('startup recovers current-format unmaterialized incoming log records', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-persistence-recovery-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const request = leaf('write', '{"recovered":true}')
    const logDirectory = join(directory, request.organizationId, request.seed, 'log', '0')
    await mkdir(logDirectory, { recursive: true })
    const sprout = { ...request, kind: 'sprout', uuid: 'tree', data: '{"indexes":[]}'}
    const records = []
    for (const item of [request, sprout]) {
        const { data: payload, ...metadataValue } = item
        const metadata = Buffer.from(JSON.stringify(metadataValue))
        const data = Buffer.from(payload)
        const header = Buffer.alloc(9)
        header.writeUInt32LE(metadata.length, 1)
        header.writeUInt32LE(data.length, 5)
        records.push(header, metadata, data)
    }
    await writeFile(join(logDirectory, 'incoming'), Buffer.concat(records))

    const persistence = await init({ directory, onError: error => { throw error } })
    assert.equal(await persistence.execute(leaf('read')), request.data)
    assert.equal(await persistence.execute({ operation: 'read', kind: 'sprout', organizationId: 'org', seed: 'tree', uuid: 'tree' }), '{"indexes":[]}')
    await persistence.idle()
    const stored = await readFile(join(directory, persistencePath(leaf('read'))), 'utf8')
    assert.equal(stored, request.data)
    assert.equal(await readFile(join(directory, persistencePath({ operation: 'read', kind: 'sprout', organizationId: 'org', seed: 'tree', uuid: 'tree' })), 'utf8'), '{"indexes":[]}')
})

test('origin identifiers retain local and external persistence ownership', async t => {
    const external = []
    const target = { async execute(request) { if (request.operation === 'read') return undefined; external.push(request); return true } }
    const { persistence } = await fixture(t, { getStorages: async () => [target] })
    await persistence.execute(leaf('write', 'ordinary'))
    await persistence.execute({ ...leaf('write', 'worker-only'), uuid: 'worker-only', workerId: 4 })
    await persistence.execute({ ...leaf('write', 'server'), uuid: 'server', serverId: 'server-a' })
    await persistence.execute({ ...leaf('write', 'both'), uuid: 'both', serverId: 'server-a', workerId: 4 })
    assert.equal(await persistence.execute(leaf('read')), 'ordinary')
    assert.equal(await persistence.execute({ ...leaf('read'), uuid: 'worker-only' }), undefined)
    assert.equal(await persistence.execute({ ...leaf('read'), uuid: 'server' }), 'server')
    assert.equal(await persistence.execute({ ...leaf('read'), uuid: 'both' }), 'both')
    await persistence.idle()
    assert.deepEqual(external.filter(request => request.operation === 'write').map(request => request.uuid), ['leaf'])
})


test('structured resource writes measure encoded bytes and preserve raw reads', async t => {
    const { persistence } = await fixture(t)
    for (const kind of ['sprouts', 'sprout', 'root', 'branch', 'leaf']) {
        const request = { organizationId: 'org', seed: 'tree', uuid: kind === 'sprout' ? 'tree' : kind, kind }
        const resource = {
            bytes: 0,
            getData() { return { text: 'é🌎', bytes: this.bytes } }
        }
        await persistence.execute({ ...request, operation: 'write', data: resource })
        const raw = await persistence.execute({ ...request, operation: 'read' })
        assert.equal(resource.bytes, Buffer.byteLength(raw))
        assert.deepEqual(JSON.parse(raw), { text: 'é🌎', bytes: 0 })
        const parsed = await persistence.execute({ ...request, operation: 'read', structured: true })
        assert.deepEqual(parsed, { text: 'é🌎', bytes: resource.bytes })
        await persistence.idle()
        assert.deepEqual(await persistence.execute({ ...request, operation: 'read', structured: true }), parsed)
    }
})

test('queued resource serialization observes live state and assigns metadata directly', async t => {
    const { persistence } = await fixture(t)
    let release, entered
    const gate = new Promise(resolve => { release = resolve })
    const started = new Promise(resolve => { entered = resolve })
    const first = { async getData() { entered(); await gate; return { first: true } } }
    const pending = persistence.execute(leaf('write', first))
    await started
    let observedBytes
    const second = { text: 'before', getData() { return { text: this.text } }, setBytes(bytes) { observedBytes = bytes } }
    const queued = persistence.execute(leaf('write', second))
    second.text = 'after'
    release()
    await Promise.all([pending, queued])
    const raw = await persistence.execute(leaf('read'))
    assert.deepEqual(JSON.parse(raw), { text: 'after' })
    assert.equal(observedBytes, Buffer.byteLength(raw))
    assert.equal(Object.hasOwn(second, 'bytes'), false)
})
