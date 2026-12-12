import { createStorage, persistencePath } from '../src/server/persistence/core.js'
import { createLeafLogs } from '../src/server/persistence/log.js'
import { init as initServerDisk } from '../src/server/persistence/server.js'
import { waitForCondition } from './benchmarks/shared/wait-for-index.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import DB from '../src/server/index.js'
import { databaseRuntimes } from '../src/server/context.js'
import { treeContexts } from '../src/server/trees/tree/context.js'
import { MemoryDisk, leafPath } from '../test-support/memory-disk.mjs'
import { waitForIdle } from './benchmarks/shared/wait-for-index.mjs'

const scope = { organizationId: 'persistence-org', storage: 'main', database: 'app', array: 'items' }
const create = db => db.execute({ ...scope, execute: 'object.create', object: { uuid: 'record', score: 7 } })
const close = db => databaseRuntimes.get(db).close()

test('persistencePath maps the four canonical kinds and enforces primary roots', () => {
    const common = { organizationId: 'org.a', primary: 'primary.1', path: 'store' }
    assert.equal(persistencePath({ ...common, operation: 'write', kind: 'roots', uuid: 'org.a' }), 'org%2Ea/roots.json')
    assert.equal(persistencePath({ ...common, operation: 'write', kind: 'root', uuid: common.primary }), 'org%2Ea/primary%2E1/root.json')
    assert.equal(persistencePath({ ...common, operation: 'write', kind: 'branch', uuid: 'branch.1' }), 'org%2Ea/primary%2E1/branch/branch%2E1.json')
    assert.equal(persistencePath({ ...common, operation: 'write', kind: 'leaf', uuid: 'leaf' }), 'org%2Ea/primary%2E1/leaf/6c656166.json')
    assert.throws(() => persistencePath({ ...common, operation: 'write', kind: 'root', uuid: 'wrong' }), /uuid must equal primary/)
    assert.throws(() => persistencePath({ ...common, operation: 'write', kind: 'unknown', uuid: 'old' }), /requires kind/)
})

test('rebuilds missing and empty field index roots from the persisted catalog', async t => {
    const basePath = await mkdtemp(join(tmpdir(), 'db-index-recovery-'))
    const open = () => DB.init({}, { prompt: false, basePath, size: 4 })
    let db = await open()
    t.after(async () => {
        await db?.close()
        await rm(basePath, { recursive: true, force: true })
    })
    const created = await db.execute({
        ...scope, execute: 'object.create',
        object: Array.from({ length: 9 }, (_, pid) => ({ worker2: { pid, status: 'stopped' } }))
    })
    assert.equal(created.success, true, created.error?.join('; '))
    const primary = join(basePath, scope.organizationId, created.object[0].parent)
    await db.close()
    db = undefined
    const metaPath = join(primary, 'root.json')
    const branchPath = ref => join(primary, 'branch', ref.uuid + '.json')
    const metadata = JSON.parse(await readFile(metaPath, 'utf8'))
    await rm(branchPath(metadata.indexes.find(ref => ref.key === 'worker2.pid')))
    await writeFile(branchPath(metadata.indexes.find(ref => ref.key === 'worker2.status')), '')

    db = await open()
    const update = await db.execute({
        ...scope, execute: 'object.update',
        object: { uuid: created.object[0].uuid, 'worker2.pid': 99, 'worker2.status': 'running' }
    })
    assert.equal(update.success, true, update.error?.join('; '))
    await db.close()
    db = await open()
    const read = query => db.execute({ ...scope, execute: 'object.read', filter: { query } })
    const running = await read({ 'worker2.pid': 99, 'worker2.status': 'running' })
    assert.equal(running.success, true, running.error?.join('; '))
    assert.deepEqual(running.object.map(leaf => leaf.uuid), [created.object[0].uuid])
    assert.equal((await read({ 'worker2.status': 'stopped' })).object.length, 8)
    const repaired = JSON.parse(await readFile(metaPath, 'utf8'))
    for (const key of ['worker2.pid', 'worker2.status'])
        assert.ok(JSON.parse(await readFile(branchPath(repaired.indexes.find(ref => ref.key === key)), 'utf8')))

    await db.close()
    db = undefined
    const pidBranch = branchPath(repaired.indexes.find(ref => ref.key === 'worker2.pid'))
    await rm(pidBranch)
    await rm(join(primary, 'leaf', Buffer.from(created.object[1].uuid).toString('hex') + '.json'))
    db = await open()
    const incomplete = await read({ 'worker2.pid': 99 })
    assert.equal(incomplete.success, false)
    assert.match(incomplete.error[0], /Missing persisted index branch/)
    await assert.rejects(readFile(pidBranch), { code: 'ENOENT' })
})

test('DB defaults to internal persistence, keeps paths adapter-owned, and reopens persisted roots, branches and leaves', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'db-persistence-'))
    const basePath = join(directory, 'database')
    let db
    try {
        db = await DB.init({}, { prompt: false, basePath, concurrency: 2, size: 4 })
        assert.equal(db.config.path, basePath)
        const created = await create(db)
        assert.equal(created.success, true, created.error?.join('; '))
        assert.equal(db.config.path, basePath)
        assert.equal(typeof db.persistence.execute, 'function')
        assert.equal('disk' in db, false)
        const runtime = databaseRuntimes.get(db)
        const org = await db.organizations.get(scope.organizationId)
        const primary = created.object[0].parent
        const tree = await runtime.trees.get(scope.organizationId, primary)
        assert.equal(tree.persistence, db.persistence)
        assert.equal('persistenceResource' in org, false)
        assert.deepEqual(org.persistence, [])
        assert.equal('disk' in tree, false)
        assert.equal('disk' in org, false)
        assert.equal('pendingDiskCount' in runtime, false)
        await waitForIdle(runtime)
        const stored = JSON.parse(await readFile(join(basePath, scope.organizationId, primary, 'leaf', Buffer.from('record').toString('hex') + '.json'), 'utf8'))
        assert.equal(stored.object.score, 7)
        const storedConfig = JSON.parse(await readFile(join(basePath, scope.organizationId, 'roots.json'), 'utf8'))
        assert.ok(storedConfig.storage.uuid)
        assert.equal(Object.hasOwn(storedConfig, 'top'), false)
        assert.equal(Object.hasOwn(storedConfig, 'leaves'), false)
        const catalog = JSON.parse(await readFile(join(basePath, scope.organizationId, primary, 'root.json'), 'utf8'))
        assert.ok(catalog.indexes.length)
        assert.ok(await readFile(join(basePath, scope.organizationId, primary, 'branch', catalog.indexes[0].uuid + '.json'), 'utf8'))
        assert.ok((await readdir(join(basePath, scope.organizationId))).includes(primary))
        await close(db)
        await db.persistence.idle()
        db = await DB.init({}, { prompt: false, config: { basePath }, size: 4 })
        const requests = [], execute = db.persistence.execute
        db.persistence.execute = request => { requests.push(request); return execute(request) }
        const uuidRead = await db.execute({ ...scope, execute: 'object.read', object: { uuid: 'record' } })
        assert.equal(uuidRead.success, true, uuidRead.error?.join('; '))
        assert.deepEqual(uuidRead.object.map(leaf => leaf.uuid), ['record'])
        const organization = await db.organizations.get(scope.organizationId)
        assert.ok(organization.roots.storage.uuid)
        assert.equal('config' in organization, false)
        assert.ok(requests.some(request => request.kind === 'leaf' && request.operation === 'read'))
        assert.ok(requests.filter(request => request.kind === 'leaf').every(request => typeof request.primary === 'string'))
        const read = await db.execute({ ...scope, execute: 'object.read', filter: { query: { score: 7 } } })
        assert.equal(read.success, true, read.error?.join('; '))
        assert.deepEqual(read.object.map(leaf => leaf.uuid), ['record'])
        await close(db)
        await db.persistence.idle()
        db = undefined
    } finally { if (db) { await close(db); await db.persistence.idle() }; await rm(directory, { recursive: true, force: true }) }
})

test('DB supplies configured scope and logical identities without physical persistence paths', async () => {
    const persistence = new MemoryDisk(), requests = []
    const execute = persistence.execute.bind(persistence)
    persistence.execute = request => { requests.push(request); return execute(request) }
    const db = await DB.init({}, { prompt: false, persistence, config: { path: 'configured-store' } })
    try {
        const created = await create(db)
        assert.equal(created.success, true, created.error?.join('; '))
        await waitForIdle(databaseRuntimes.get(db))
        const primary = created.object[0].parent
        assert.ok(requests.every(request => request.path === 'configured-store'))
        assert.ok(requests.every(request => ['roots', 'root', 'branch', 'leaf'].includes(request.kind)))
        assert.ok(requests.some(request => request.kind === 'roots' && request.uuid === scope.organizationId))
        assert.ok(requests.some(request => request.kind === 'root' && request.uuid === primary && JSON.parse(request.data ?? '{}').indexes?.length))
        assert.ok(requests.some(request => request.kind === 'leaf' && request.uuid === 'record' && request.primary === primary))
        await databaseRuntimes.get(db).trees.harvest({ organizationId: scope.organizationId })
        const read = await db.execute({ ...scope, execute: 'object.read', filter: { query: { score: 7 } } })
        assert.equal(read.success, true, read.error?.join('; '))
        assert.deepEqual(read.object.map(leaf => leaf.uuid), ['record'])
    } finally { await close(db); await persistence.idle() }
})

test('organization initialization distinguishes persistence failures from missing roots', async () => {
    const requests = []
    let fail = true
    const persistence = {
        queue: {},
        execute(request) {
            requests.push(request)
            if (request.operation !== 'read') return
            if (fail) throw Object.assign(new Error('Persistence is unavailable'), { code: 'EIO' })
            throw Object.assign(new Error('No saved roots'), { code: 'ENOENT' })
        }
    }
    const db = await DB.init({}, { prompt: false, persistence })
    try {
        await assert.rejects(db.organizations.get(scope.organizationId), /Persistence is unavailable/)
        assert.equal(requests.some(request => request.operation === 'write'), false)
        fail = false
        const organization = await db.organizations.get(scope.organizationId)
        assert.ok(organization.roots.storage.uuid)
        assert.ok(requests.some(request => request.operation === 'write' && request.kind === 'roots'))
    } finally { await db.close() }
})

test('the existing directory setting still configures default persistence', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'db-directory-'))
    const db = await DB.init({}, { prompt: false, directory })
    try {
        assert.equal(db.config.path, directory)
        const created = await create(db)
        assert.equal(created.success, true)
        await waitForIdle(databaseRuntimes.get(db))
        assert.ok(await readFile(join(directory, scope.organizationId, created.object[0].parent, 'leaf', Buffer.from('record').toString('hex') + '.json'), 'utf8'))
    } finally { await close(db); await db.persistence.idle(); await rm(directory, { recursive: true, force: true }) }
})

test('public persistence replacement reaches current and future organizations and Trees', async () => {
    const original = new MemoryDisk(), calls = []
    const db = await DB.init({ persistence: original }, { prompt: false })
    try {
        assert.equal(db.persistence, original)
        const created = await create(db)
        assert.equal(created.success, true)
        await waitForIdle(databaseRuntimes.get(db))
        const tree = await databaseRuntimes.get(db).trees.get(scope.organizationId, created.object[0].parent)
        const replacement = { queue: original.queue, execute(request) { calls.push(request); return original.execute(request) } }
        db.persistence = replacement
        assert.equal(db.persistence, replacement)
        assert.equal(tree.persistence, replacement)
        const updated = await db.execute({ ...scope, execute: 'object.update', object: { uuid: 'record', score: 8 } })
        assert.equal(updated.success, true)
        assert.deepEqual((await db.organizations.get(scope.organizationId)).persistence, [])
        assert.equal((await db.execute({ ...scope, organizationId: 'another-org', execute: 'object.create', object: { value: 1 } })).success, true)
        await waitForIdle(databaseRuntimes.get(db))
        assert.ok(calls.some(request => request.operation === 'write' && request.kind === 'leaf'))
        assert.ok(calls.some(request => request.operation === 'write' && request.kind === 'branch'))
        assert.ok(calls.some(request => request.organizationId === 'another-org'))
        assert.throws(() => { db.persistence = {} }, /execute.*queue/)
        assert.equal(db.persistence, replacement)
        db.persistence = false
        const memoryOnly = await db.execute({ ...scope, execute: 'object.update', object: { uuid: 'record', score: 9 } })
        assert.equal(memoryOnly.success, true)
        assert.equal(Object.keys(tree.persistence.queue).length, 0)
    } finally { await close(db); await original.idle() }
})

test('explicit disabling overrides host persistence and keeps the in-memory indexing lifecycle', async () => {
    const adapter = { get queue() { assert.fail('disabled host persistence was accessed') }, execute() { assert.fail('disabled host persistence was called') } }
    for (const options of [{ persistence: false }, { config: { persistence: false } }]) {
        const db = await DB.init({ persistence: adapter }, { prompt: false, ...options })
        try {
            const created = await create(db)
            assert.equal(created.success, true)
            const runtime = databaseRuntimes.get(db)
            await waitForIdle(runtime)
            assert.equal(runtime.pendingPersistenceCount, 0)
            assert.equal(Object.keys(db.persistence.queue).length, 0)
            const tree = await runtime.trees.get(scope.organizationId, created.object[0].parent)
            assert.equal(tree.persistence, db.persistence)
            assert.equal(treeContexts.get(tree).leafCount, 1)
            assert.equal((await db.execute({ ...scope, execute: 'object.read', filter: { query: { score: 7 } } })).object.length, 1)
        } finally { await close(db) }
    }
})


test('storage retention modes require an enabled persistence resource', async () => {
    for (const mode of ['disk-first', 'disk-cache'])
        await assert.rejects(DB.init({}, { prompt: false, persistence: false, mode }), /requires persistence/)
})


test('harvesting stores pending leaves as a log and drops the Tree before leaf materialization', async () => {
    const files = new Map()
    let release, started
    const gate = new Promise(resolve => { release = resolve })
    const blocked = new Promise(resolve => { started = resolve })
    let held = false
    const access = async (request, path) => {
        if (request.operation === 'write') {
            if (!held && request.kind === 'roots') { held = true; started(); await gate }
            files.set(path, request.data); return true
        }
        if (request.operation === 'delete') { files.delete(path); return true }
        if (request.operation === 'has') return files.has(path)
        if (!files.has(path)) throw Object.assign(Error('Missing'), { code: 'ENOENT' })
        return files.get(path)
    }
    const logs = createLeafLogs(access, persistencePath, async (path, position, length) => Buffer.from(files.get(path)).subarray(position, position + length).toString('utf8'))
    let allowMaterialization = false
    const materializationWaiters = new Set()
    logs.materialize = () => allowMaterialization ? Promise.resolve(true) : new Promise(resolve => materializationWaiters.add(resolve)) // Keep the persisted log as the only leaf source until cleanup.
    const persistence = createStorage(access, { resolvePath: persistencePath, logs, concurrency: 1 })
    const db = await DB.init({}, { prompt: false, persistence })
    const runtime = databaseRuntimes.get(db)
    try {
        const created = await create(db)
        assert.equal(created.success, true)
        const primary = created.object[0].parent
        await blocked
        await waitForCondition(() => runtime.pendingIndexCount === 0)
        const org = await db.organizations.get(scope.organizationId)
        const harvesting = runtime.trees.harvest({ organizationId: scope.organizationId, uuid: primary })
        release()
        assert.deepEqual(await harvesting, { count: 1 })
        assert.equal(runtime.trees.organizations.get(scope.organizationId).trees.has(primary), false)
        assert.ok([...files.keys()].some(path => path.endsWith(primary + '/leaves.log')))
        assert.equal([...files.keys()].some(path => path.endsWith('/leaf/' + Buffer.from('record').toString('hex') + '.json')), false)
        const response = await db.execute({ ...scope, execute: 'object.read', object: { uuid: 'record' } })
        assert.equal(response.success, true, response.error?.join('; '))
        assert.equal(response.object[0].score, 7)
    } finally { allowMaterialization = true; for (const resolve of materializationWaiters) resolve(true); materializationWaiters.clear(); release(); await runtime.close() }
})

test('leaf log offsets agree before and after reopening a merged UTF-8 snapshot', async () => {
    const files = new Map(), mutations = []
    const access = async (request, path) => {
        if (request.operation === 'write') files.set(path, request.data)
        if (request.operation === 'delete') files.delete(path)
        if (request.operation === 'has') return files.has(path)
        if (request.kind === 'leaf' && request.operation !== 'read' && request.operation !== 'has')
            mutations.push(request)
        if (request.operation !== 'read') return
        if (!files.has(path)) throw Object.assign(new Error('Missing'), { code: 'ENOENT' })
        return files.get(path)
    }
    const readRange = async (path, offset, length) =>
        Buffer.from(files.get(path)).subarray(offset, offset + length).toString('utf8')
    const scope = { organizationId: 'org', primary: 'primary' }
    const harvest = { ...scope, operation: 'harvest', kind: 'root', uuid: scope.primary }
    const leaf = (uuid, operation = 'read') => ({ ...scope, uuid, operation, kind: 'leaf' })
    const job = (uuid, data, generation) => ({ request: {
        ...leaf(uuid, data === undefined ? 'delete' : 'write'), data, persistenceGeneration: generation
    } })
    const first = '{"message":"café ☕"}', second = '{"message":"東京 🌐"}'
    const logs = createLeafLogs(access, persistencePath, readRange)
    await logs.save(harvest, [job('前', first, 1), job('updated', first, 2), job('deleted', first, 3)])
    assert.equal(await logs.read(leaf('updated'), persistencePath(leaf('updated'))), first)

    files.set(persistencePath(leaf('deleted')), 'older version')
    await logs.save(harvest, [job('updated', Buffer.from(second), 4), job('deleted', undefined, 5)])
    const reopened = createLeafLogs(access, persistencePath, readRange)
    for (const reader of [logs, reopened]) {
        assert.equal(await reader.read(leaf('前'), persistencePath(leaf('前'))), first)
        assert.equal(await reader.read(leaf('updated'), persistencePath(leaf('updated'))), second)
        assert.equal(await reader.read(leaf('deleted'), persistencePath(leaf('deleted'))), undefined)
        assert.equal(await reader.read(leaf('deleted', 'has'), persistencePath(leaf('deleted'))), false)
    }
    assert.equal(await reopened.materialize(harvest, 2), false)
    assert.equal(await reopened.materialize(harvest, 2), true)
    assert.deepEqual(mutations.map(({ uuid, persistenceGeneration }) => [uuid, persistenceGeneration]), [
        ['前', 1], ['updated', 4], ['deleted', 5]
    ])
    assert.equal(files.get(persistencePath(leaf('前'))), first)
    assert.equal(files.get(persistencePath(leaf('updated'))), second)
    assert.equal(files.has(persistencePath(leaf('deleted'))), false)
    assert.equal([...files.keys()].some(path => path.endsWith('/leaves.log')), false)
})

test('Node persistence shares directory creation and rebuilds its directory state after clear', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'db-directory-state-'))
    try {
        const disk = await initServerDisk({ directory, concurrency: 8 })
        const base = { organizationId: 'org', primary: 'primary', path: directory, kind: 'branch' }
        const batch = Array.from({ length: 12 }, (_, i) => ({ ...base, uuid: 'branch' + i, data: JSON.stringify(i) }))
        for (let round = 0; round < 2; round++) {
            for (const request of batch) disk.execute({ ...request, operation: 'write' })
            await disk.idle()
            for (const { uuid, data } of batch)
                assert.equal(await disk.execute({ ...base, uuid, operation: 'read' }), data)

            const alternate = { ...base, path: join(directory, 'alternate'), uuid: 'branch0' }
            disk.execute({ ...alternate, operation: 'write', data: 'alternate' })
            await disk.idle()
            assert.equal(await disk.execute({ ...alternate, operation: 'read' }), 'alternate')
            assert.equal(await disk.execute({ ...base, uuid: 'branch0', operation: 'read' }), '0')
            await disk.execute({ operation: 'clear', kind: 'directory' })
        }
    } finally {
        await rm(directory, { recursive: true, force: true })
    }
})
