import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import DB from '../src/index.js'
import { databaseRuntimes } from '../src/runtime.js'
import { treeContexts } from '../src/tree/internal.js'
import { MemoryDisk, leafPath } from '../test-support/memory-disk.mjs'
import { waitForIdle } from './benchmarks/shared/wait-for-index.mjs'

const scope = { organization_id: 'persistence-org', storage: 'main', database: 'app', array: 'items' }
const create = db => db.send({ ...scope, method: 'object.create', object: { uuid: 'record', score: 7 } })
const close = db => databaseRuntimes.get(db).close()

test('DB defaults to CoCreate Disk, preserves basePath/layout, and reopens persisted roots, branches and leaves', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'db-persistence-'))
    const basePath = join(directory, 'database')
    let db
    try {
        db = await DB.init({}, { prompt: false, basePath, concurrency: 2, size: 4 })
        const created = await create(db)
        assert.equal(created.success, true, created.error?.join('; '))
        assert.equal(db.config.basePath, basePath)
        assert.equal(typeof db.persistence.execute, 'function')
        assert.equal('disk' in db, false)
        const runtime = databaseRuntimes.get(db)
        const org = await db.organizations.get(scope.organization_id)
        const primary = created.object[0].parent
        const tree = await runtime.trees.get(scope.organization_id, primary)
        assert.equal(tree.persistence, db.persistence)
        assert.equal(org.persistence, db.persistence)
        assert.equal('disk' in tree, false)
        assert.equal('disk' in org, false)
        assert.equal('pendingDiskCount' in runtime, false)
        await waitForIdle(runtime)
        const stored = JSON.parse(await readFile(join(basePath, leafPath('record', scope.organization_id)), 'utf8'))
        assert.equal(stored.object.score, 7)
        assert.ok(JSON.parse(await readFile(join(basePath, scope.organization_id, 'config.json'), 'utf8')).top)
        const catalog = JSON.parse(await readFile(join(basePath, scope.organization_id, 'trees', primary, 'config.json'), 'utf8'))
        assert.ok(catalog.indexes.length)
        assert.ok(await readFile(join(basePath, scope.organization_id, 'branches', catalog.indexes[0].uuid + '.json'), 'utf8'))
        await close(db)
        await db.persistence.idle()
        db = await DB.init({}, { prompt: false, config: { basePath }, size: 4 })
        const read = await db.send({ ...scope, method: 'object.read', filter: { query: { score: 7 } } })
        assert.equal(read.success, true, read.error?.join('; '))
        assert.deepEqual(read.object.map(leaf => leaf.uuid), ['record'])
        await close(db)
        await db.persistence.idle()
        db = undefined
    } finally { if (db) { await close(db); await db.persistence.idle() }; await rm(directory, { recursive: true, force: true }) }
})

test('the existing directory setting still configures default Disk', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'db-directory-'))
    const db = await DB.init({}, { prompt: false, directory })
    try {
        assert.equal((await create(db)).success, true)
        await waitForIdle(databaseRuntimes.get(db))
        assert.ok(await readFile(join(directory, leafPath('record', scope.organization_id)), 'utf8'))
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
        const tree = await databaseRuntimes.get(db).trees.get(scope.organization_id, created.object[0].parent)
        const replacement = { queue: original.queue, execute(request) { calls.push(request); return original.execute(request) } }
        db.persistence = replacement
        assert.equal(db.persistence, replacement)
        assert.equal(tree.persistence, replacement)
        const updated = await db.send({ ...scope, method: 'object.update', object: { uuid: 'record', score: 8 } })
        assert.equal(updated.success, true)
        assert.equal((await db.organizations.get(scope.organization_id)).persistence, replacement)
        assert.equal((await db.send({ ...scope, organization_id: 'another-org', method: 'object.create', object: { value: 1 } })).success, true)
        await waitForIdle(databaseRuntimes.get(db))
        assert.ok(calls.some(request => request.operation === 'write' && request.kind === 'leaf'))
        assert.ok(calls.some(request => request.operation === 'write' && request.kind === 'branch'))
        assert.ok(calls.some(request => request.organization_id === 'another-org'))
        assert.throws(() => { db.persistence = {} }, /execute.*queue/)
        assert.equal(db.persistence, replacement)
        db.persistence = false
        const memoryOnly = await db.send({ ...scope, method: 'object.update', object: { uuid: 'record', score: 9 } })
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
            const tree = await runtime.trees.get(scope.organization_id, created.object[0].parent)
            assert.equal(tree.persistence, db.persistence)
            assert.equal(treeContexts.get(tree).leafCount, 1)
            assert.equal((await db.send({ ...scope, method: 'object.read', filter: { query: { score: 7 } } })).object.length, 1)
        } finally { await close(db) }
    }
})


test('storage retention modes require an enabled persistence resource', async () => {
    for (const mode of ['disk-first', 'disk-cache'])
        await assert.rejects(DB.init({}, { prompt: false, persistence: false, mode }), /requires persistence/)
})
