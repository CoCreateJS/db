import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { init, persistencePath } from '../src/server/persistence/index.js'

async function fixture(t, options = {}) {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-persistence-'))
    const persistence = await init({ directory, onError: error => { throw error }, ...options })
    t.after(async () => { await persistence.idle(); await rm(directory, { recursive: true, force: true }) })
    return { directory, persistence }
}

const leaf = (operation, data) => ({ operation, kind: 'leaf', organizationId: 'org', seed: 'tree',
    seeds: { storage: 'storage', database: 'app', array: 'items' }, uuid: 'leaf', ...(data === undefined ? {} : { data }) })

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
    const longField = address('root', 0, '.'.repeat(86))
    assert.equal(longField.split('/roots/')[1], `${'%2E'.repeat(85)}/%2E/0.json`)
})

test('structural addresses list and restore at each named hierarchy depth without colliding with children', async t => {
    const { persistence } = await fixture(t)
    const scopes = [
        {},
        { storage: 'roots' },
        { storage: 'roots', database: 'profile.name' },
        { storage: 'roots', database: 'profile.name', array: '0.json' }
    ]
    for (const [index, seeds] of scopes.entries()) {
        const scope = { organizationId: 'org', seeds }
        const root = { operation: 'write', kind: 'root', uuid: 0, key: 'profile.name', ...scope, data: JSON.stringify({ depth: index }) }
        const branch = { operation: 'write', kind: 'branch', uuid: `branch-${index}`, key: 'profile.name', ...scope, data: JSON.stringify({ depth: index }) }
        await persistence.execute(root)
        await persistence.execute(branch)
        await persistence.idle()
        assert.deepEqual(await persistence.execute({ ...root, operation: 'list' }), [0])
        assert.deepEqual(await persistence.execute({ ...branch, operation: 'list' }), [`branch-${index}`])
        assert.equal(await persistence.execute({ ...root, operation: 'read' }), root.data)
        assert.equal(await persistence.execute({ ...branch, operation: 'read' }), branch.data)
    }

    const orgRoot = persistencePath({ operation: 'write', kind: 'root', organizationId: 'org', seeds: {}, key: 'storage', uuid: 0 })
    const childSprout = persistencePath({ operation: 'write', kind: 'sprout', organizationId: 'org',
        seeds: { storage: 'roots', database: 'storage', array: '0.json' } })
    assert.equal(orgRoot, 'org/roots/storage/0.json')
    assert.equal(childSprout, 'org/roots/storage/0%2Ejson/sprout.json')
    assert.notEqual(orgRoot, childSprout)
})

test('named Sprout addresses support contiguous named hierarchy prefixes', () => {
    const address = seeds => persistencePath({ operation: 'read', kind: 'sprout', organizationId: 'org', seeds })
    assert.equal(address({ storage: 'storage' }), 'org/storage/sprout.json')
    assert.equal(address({ storage: 'production', database: 'database' }), 'org/production/database/sprout.json')
    assert.equal(address({ storage: 'production', database: 'app', array: 'contacts' }), 'org/production/app/contacts/sprout.json')
    assert.notEqual(address({ storage: 'production', database: 'app', array: 'contacts' }),
        address({ storage: 'development', database: 'app', array: 'contacts' }))
    assert.equal(persistencePath({ operation: 'list', kind: 'sprout', organizationId: 'org', seeds: { storage: 'production' } }), 'org/production')
    assert.throws(() => address({ database: 'app' }), /contiguous named scope/)
    assert.throws(() => address({}), /requires a named scope/)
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


test('fresh named Sprout identities resolve directly to their canonical file address', async t => {
    const { directory, persistence } = await fixture(t)
    const scope = { organizationId: 'sprout-org', seeds: { storage: 'test', database: 'app', array: 'items' } }
    const uuid = persistencePath({ operation: 'read', kind: 'sprout', ...scope })
    const request = { operation: 'write', kind: 'sprout', ...scope, seed: uuid, uuid, data: JSON.stringify({ uuid, seeds: { object: {} } }) }
    await persistence.execute(request)
    await persistence.idle()
    assert.equal(await persistence.execute({ ...request, operation: 'read' }), request.data)
    assert.equal(await readFile(join(directory, uuid), 'utf8'), request.data)
    assert.equal(uuid, 'sprout-org/test/app/items/sprout.json')
})

test('standalone persistence exposes execute, idle, and storage execution and drains latest CRUD state', async t => {
    const { persistence } = await fixture(t)
    assert.deepEqual(Object.keys(persistence).sort(), ['execute', 'idle', 'storage'])
    const writes = Array.from({ length: 12 }, (_, index) => persistence.execute(leaf('write', JSON.stringify({ index }))))
    await Promise.all(writes)
    assert.deepEqual(JSON.parse(await persistence.execute(leaf('read'))), { index: 11 })
    await persistence.execute(leaf('delete'))
    assert.equal(await persistence.execute(leaf('read')), undefined)
    await persistence.idle()
    assert.equal(await persistence.execute(leaf('has')), false)
})

test('persistence exposes a replaceable storage executor that receives native requests and returns native results', async t => {
    const { persistence } = await fixture(t)
    const received = []
    const firstResult = Uint8Array.from([0, 7, 255, 9])
    const first = async request => { received.push(request); return firstResult }
    persistence.storage.execute = first
    const request = { ...leaf('read'), kind: 'binary', uuid: 'external-first', bytes: true,
        position: 3, length: 4, custom: { identity: 'retained' } }
    const result = await persistence.execute(request)
    assert.equal(result, firstResult)
    assert.equal(received.length, 1)
    assert.deepEqual(received[0], request)
    assert.equal(received[0].custom, request.custom)

    const secondResult = { items: ['next'], nextCursor: 'cursor-2' }
    persistence.storage.execute = async value => { received.push(value); return secondResult }
    const pageRequest = { operation: 'list', kind: 'leaf', organizationId: 'org', seed: 'tree',
        seeds: request.seeds, uuid: 'page-1', cursor: 0, limit: 1 }
    assert.equal(await persistence.execute(pageRequest), secondResult)
    assert.equal(received.length, 2)
    assert.deepEqual(received[1], pageRequest)
})

test('storage execution preserves organization isolation and local and Awareness precedence', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-persistence-precedence-'))
    const peerReads = []
    const server = {
        id: 'local',
        async send(request) {
            peerReads.push(request)
            return { success: true, data: 'awareness-value' }
        }
    }
    server.send.getAwareness = async payload => payload.object === 'awareness-resource' ? [{ serverId: 'peer' }] : []
    const persistence = await init({ directory, server, awarenessExecute: async () => ({ success: true }), onError: error => { throw error } })
    t.after(async () => { await persistence.idle(); await rm(directory, { recursive: true, force: true }) })
    const received = []
    persistence.storage.execute = async request => {
        received.push(request)
        return 'external-' + request.organizationId
    }
    const request = { ...leaf('read'), uuid: 'org-owned-resource' }
    assert.equal(await persistence.execute({ ...request, organizationId: 'org-a' }), 'external-org-a')
    assert.equal(await persistence.execute({ ...request, organizationId: 'org-b' }), 'external-org-b')
    assert.deepEqual(received.slice(0, 2).map(value => value.organizationId), ['org-a', 'org-b'])

    const local = { ...leaf('write', 'local-value'), uuid: 'local-resource' }
    await persistence.execute(local)
    await persistence.idle()
    received.length = 0
    assert.equal(await persistence.execute({ ...local, operation: 'read' }), 'local-value')
    assert.deepEqual(received, [], 'a local hit does not call external storage')

    const aware = { ...leaf('read'), uuid: 'awareness-resource' }
    assert.equal(await persistence.execute(aware), 'awareness-value')
    assert.equal(peerReads.length, 1)
    assert.equal(received.length, 0, 'an Awareness hit does not call external storage')
})

test('storage execution failure keeps existing deferred handoff reporting', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-storage-failure-'))
    const errors = []
    const persistence = await init({ directory, onError: error => errors.push(error) })
    t.after(async () => { await persistence.idle().catch(() => {}); await rm(directory, { recursive: true, force: true }) })
    persistence.storage.execute = async () => { throw new Error('storage function failed') }
    await persistence.execute(leaf('write', 'local-success'))
    await assert.rejects(persistence.idle(), /storage function failed/)
    assert.equal(errors.length, 1)
    assert.match(errors[0].message, /storage function failed/)
})

test('assigned storage executor receives one materialized local write handoff', async t => {
    const { persistence } = await fixture(t)
    const received = []
    persistence.storage.execute = async request => { received.push(request); return { accepted: true } }
    const request = { ...leaf('write', '{"object":{"uuid":"external-write"}}'), kind: 'leaf' }
    await persistence.execute(request)
    await persistence.idle()
    assert.equal(received.length, 1)
    assert.equal(received[0].operation, 'write')
    assert.equal(received[0].uuid, request.uuid)
    assert.deepEqual(Buffer.from(received[0].data), Buffer.from(request.data))
})

test('assigned storage execution receives data only after local materialization', async t => {
    const calls = []
    const { persistence } = await fixture(t)
    persistence.storage.execute = async request => { calls.push(request); return true }
    await persistence.execute(leaf('write', 'confirmed'))
    await persistence.idle()
    assert.ok(calls.some(request => request.operation === 'write' && request.data?.toString() === 'confirmed'))
})


test('external storage receives both Sprout kinds and unchanged identities', async t => {
    const writes = []
    const { persistence } = await fixture(t)
    persistence.storage.execute = async request => {
        if (request.operation === 'write') writes.push(request)
        return true
    }
    for (const kind of ['sprouts', 'sprout']) {
        const uuid = kind === 'sprouts' ? 'org' : 'org/storage/sprout.json'
        await persistence.execute({ operation: 'write', kind, organizationId: 'org', seed: uuid,
            ...(kind === 'sprout' ? { seeds: { storage: 'storage' } } : {}), uuid, data: JSON.stringify({ uuid }) })
    }
    await persistence.idle()
    assert.deepEqual(writes.map(({ kind, uuid }) => [kind, uuid]), [['sprouts', 'org'], ['sprout', 'org/storage/sprout.json']])
})

test('external structural storage receives the field path and named Sprout scope', async t => {
    const writes = []
    const { persistence } = await fixture(t)
    persistence.storage.execute = async request => {
        if (request.operation === 'write') writes.push(request)
        return { accepted: true }
    }
    const request = {
        operation: 'write', kind: 'branch', organizationId: 'org',
        seed: 'org/production/app/contacts/sprout.json',
        seeds: { storage: 'production', database: 'app', array: 'contacts' },
        key: 'profile.addresses[0].postalCode', uuid: 0, data: '{"length":0}'
    }
    await persistence.execute(request)
    await persistence.idle()
    assert.equal(writes.length, 1)
    assert.equal(writes[0].key, request.key)
    assert.equal(writes[0].seed, request.seed)
    assert.deepEqual(writes[0].seeds, request.seeds)
    assert.equal(writes[0].uuid, request.uuid)
})

test('remote structural transfer receives the field path and named Sprout scope', async t => {
    const sent = []
    const { persistence } = await fixture(t, { server: { async send(request) {
        sent.push(request)
        return { success: true, data: { accepted: true } }
    } } })
    const organizationId = 'remote-structural-scope'
    const definitions = {
        storage: {}, database: { parent: 'storage' }, array: { parent: 'database' }, object: { parent: 'array' }
    }
    const scopes = [
        { storage: 'storage' },
        { storage: 'production', database: 'database' },
        { storage: 'production', database: 'app', array: 'array' },
        { storage: 'production', database: 'app', array: 'contacts' }
    ]
    const write = resource => persistence.execute({ operation: 'write', ...resource })
    await write({ kind: 'sprouts', organizationId, seed: organizationId, uuid: organizationId,
        data: JSON.stringify({ seeds: definitions }) })
    for (const seeds of scopes) {
        const uuid = persistencePath({ operation: 'read', kind: 'sprout', organizationId, seeds })
        await write({ kind: 'sprout', organizationId, seed: uuid, seeds, uuid,
            data: JSON.stringify({ indexes: seeds.array === 'contacts' ? [{ key: 'profile.name' }] : [] }) })
    }
    const leaves = [
        { seeds: scopes[0], uuid: 'storage-leaf', object: { _tree: 'storage', name: 'production' } },
        { seeds: scopes[1], uuid: 'database-leaf', object: { _tree: 'database', name: 'app' } },
        { seeds: scopes[2], uuid: 'array-leaf', object: { _tree: 'array', name: 'contacts' } }
    ]
    for (const leaf of leaves) {
        const seed = persistencePath({ operation: 'read', kind: 'sprout', organizationId, seeds: leaf.seeds })
        await write({ kind: 'leaf', organizationId, seed, seeds: leaf.seeds, uuid: leaf.uuid,
            data: JSON.stringify(leaf.object) })
    }
    const structuralScope = scopes[3]
    const structuralSeed = persistencePath({ operation: 'read', kind: 'sprout', organizationId, seeds: structuralScope })
    for (const kind of ['root', 'branch']) await write({ kind, organizationId, seed: structuralSeed,
        seeds: structuralScope, key: 'profile.name', uuid: 0, data: JSON.stringify({ length: 0 }) })

    const exported = await persistence.execute({ operation: 'export', organizationId, server: 'remote' })
    assert.ok(exported.count > 0)
    for (const kind of ['root', 'branch']) {
        const request = sent.find(value => value.kind === kind)
        assert.equal(request.execute, 'db.persistence.write')
        assert.equal(request.key, 'profile.name')
        assert.equal(request.seed, structuralSeed)
        assert.deepEqual(request.seeds, structuralScope)
        assert.equal(request.uuid, 0)
    }
})

test('stale external reads cannot overwrite a newer local mutation', async t => {
    let resolveRemote
    const remote = new Promise(resolve => { resolveRemote = resolve })
    const { persistence } = await fixture(t)
    persistence.storage.execute = async request => request.operation === 'read' ? remote : true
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
    const logDirectory = join(directory, request.organizationId, 'storage', 'app', 'items', 'log', '0')
    await mkdir(logDirectory, { recursive: true })
    const sprout = { ...request, kind: 'sprout', seed: 'org/storage/app/items/sprout.json', uuid: 'org/storage/app/items/sprout.json', data: '{"indexes":[]}'}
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
    assert.equal(await persistence.execute({ ...sprout, operation: 'read' }), '{"indexes":[]}')
    await persistence.idle()
    const stored = await readFile(join(directory, persistencePath(leaf('read'))), 'utf8')
    assert.equal(stored, request.data)
    assert.equal(await readFile(join(directory, persistencePath({ ...sprout, operation: 'read' })), 'utf8'), '{"indexes":[]}')
})

test('oplog recovery retains field-scoped Root and Branch addresses', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-structural-recovery-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const scopes = [
        {},
        { storage: 'production' },
        { storage: 'production', database: 'app' },
        { storage: 'production', database: 'app', array: 'contacts' }
    ]
    const requests = []
    for (const seeds of scopes) {
        const owner = ['org', ...Object.values(seeds)]
        const seed = seeds.storage === undefined ? 'org' : `${owner.join('/')}/sprout.json`
        const scope = { organizationId: 'org', seed, seeds, key: 'profile.addresses[0].postalCode' }
        const current = [
            { ...scope, operation: 'write', kind: 'root', uuid: 0, data: '{"length":1}' },
            { ...scope, operation: 'write', kind: 'branch', uuid: 0, data: '{"length":1}' }
        ]
        requests.push(...current)
        const logDirectory = join(directory, ...owner, 'log', '0')
        await mkdir(logDirectory, { recursive: true })
        const records = []
        for (const item of current) {
            const { data: payload, ...metadataValue } = item
            const metadata = Buffer.from(JSON.stringify(metadataValue))
            const data = Buffer.from(payload)
            const header = Buffer.alloc(9)
            header.writeUInt32LE(metadata.length, 1)
            header.writeUInt32LE(data.length, 5)
            records.push(header, metadata, data)
        }
        await writeFile(join(logDirectory, 'incoming'), Buffer.concat(records))
    }

    const persistence = await init({ directory, onError: error => { throw error } })
    for (const request of requests)
        assert.equal(await persistence.execute({ ...request, operation: 'read' }), request.data)
})

test('origin identifiers retain local and external persistence ownership', async t => {
    const external = []
    const { persistence } = await fixture(t)
    persistence.storage.execute = async request => {
        if (request.operation === 'read') return undefined
        external.push(request)
        return true
    }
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
        const request = { organizationId: 'org', seed: 'org/storage/app/items/sprout.json',
            seeds: { storage: 'storage', database: 'app', array: 'items' },
            key: ['root', 'branch'].includes(kind) ? 'field' : undefined,
            uuid: kind === 'sprout' ? 'org/storage/app/items/sprout.json' : ['root', 'branch'].includes(kind) ? 0 : kind, kind }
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
