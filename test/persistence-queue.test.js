import test from 'node:test'
import assert from 'node:assert/strict'
import { createRuntime } from '../test-support/runtime.mjs'
import { treeContexts } from '../src/server/trees/tree/context.js'
import { MemoryDisk, leafPath } from '../test-support/memory-disk.mjs'
import { createStorage } from '../src/server/persistence/core.js'
import { waitForIndex, waitForIdle, waitForCondition } from './benchmarks/shared/wait-for-index.mjs'

const scope = { organizationId: 'queue-org', storage: 'main', database: 'app', array: 'items' }
const create = (db, object) => db.execute({ ...scope, execute: 'object.create', object })
const read = (db, query) => db.execute({ ...scope, execute: 'object.read', filter: { query, limit: 0 } })
const gate = () => {
    let release, enter
    return { blocked: new Promise(resolve => { release = resolve }), started: new Promise(resolve => { enter = resolve }),
        release: () => release(), enter: () => enter() }
}

test('blocked persistence does not block indexing/searchability, and queue groups leaf/branch work under its primary UUID', async () => {
    const persistence = new MemoryDisk(), hold = gate()
    const execute = persistence.access.bind(persistence)
    persistence.access = async request => {
        if (request.operation === 'write' && request.path.includes('/leaf/')) { hold.enter(); await hold.blocked }
        return await execute(request)
    }
    const db = await createRuntime({}, { persistence, size: 8 })
    try {
        const response = await create(db, Array.from({ length: 1100 }, (_, score) => ({ score })))
        assert.equal(response.success, true, response.error?.join('; '))
        await hold.started
        await waitForIndex(db, { timeoutMs: 3000 })
        assert.equal(db.pendingIndexCount, 0)
        assert.ok(db.pendingPersistenceCount > 0)
        const indexed = await read(db, { score: { $gte: 0 } })
        assert.equal(indexed.object.length, 1100)
        const primary = response.object[0].parent
        const tree = await db.trees.get(scope.organizationId, primary)
        const context = treeContexts.get(tree)
        const snapshot = JSON.parse(JSON.stringify(persistence.queue))
        assert.ok(Object.hasOwn(snapshot, primary))
        assert.equal(Object.keys(snapshot[primary].leaf).length, 1100)
        assert.equal(Object.keys(snapshot[primary].branch).length, 0, 'priority branch writes complete before blocked leaves')
        assert.ok(persistence.events.includes('branch-write'))
        const operation = snapshot[primary].leaf[response.object[0].uuid]
        assert.equal(operation.operation, 'write')
        assert.equal(JSON.parse(operation.data).object.score, 0)
        assert.deepEqual(await db.trees.harvest({ organizationId: scope.organizationId, uuid: primary }), { count: 0 })
        hold.release()
        await waitForIdle(db)
        assert.deepEqual(await db.trees.harvest({ organizationId: scope.organizationId, uuid: primary }), { count: 1 })
        assert.equal((await read(db, { score: 1099 })).object.length, 1, 'stored indexes hydrate correctly after completion')
    } finally { hold.release(); await db.close().catch(() => {}) }
})

test('new updates coalesce separately from an in-flight write and the latest bytes survive cold hydration', async () => {
    const persistence = new MemoryDisk(), hold = gate(), writes = []
    const execute = persistence.access.bind(persistence)
    persistence.access = async request => {
        if (request.operation === 'write' && request.path.endsWith('/' + leafPath('live')) && request.organizationId === scope.organizationId) {
            writes.push(request.data)
            if (writes.length === 1) { hold.enter(); await hold.blocked }
        }
        return await execute(request)
    }
    const db = await createRuntime({}, { persistence, size: 8 })
    try {
        assert.equal((await create(db, { uuid: 'live', score: 0 })).success, true)
        await hold.started
        for (const score of [1, 2]) {
            assert.equal((await db.execute({ ...scope, execute: 'object.update', object: { uuid: 'live', score } })).success, true)
            await waitForIndex(db)
        }
        assert.equal(JSON.parse(writes[0]).object.score, 0, 'later mutations cannot change bytes already handed to persistence')
        assert.equal((await read(db, { score: 2 })).object.length, 1)
        hold.release()
        await waitForIdle(db)
        assert.deepEqual(writes.map(data => JSON.parse(data).object.score), [0, 2])
        assert.equal(JSON.parse(persistence.readLeaf('live')).object.score, 2)
        await db.trees.harvest({ organizationId: scope.organizationId })
        assert.equal((await read(db, { score: 0 })).object.length, 0)
        assert.equal((await read(db, { score: 1 })).object.length, 0)
        assert.equal((await read(db, { score: 2 })).object[0].uuid, 'live')
    } finally { hold.release(); await db.close().catch(() => {}) }
})

test('delete during an in-flight write remains the final intent and UUID reuse proceeds after index cleanup and handoff', async () => {
    const persistence = new MemoryDisk(), hold = gate()
    const execute = persistence.access.bind(persistence)
    let first = true
    persistence.access = async request => {
        if (first && request.operation === 'write' && request.path.endsWith('/' + leafPath('gone')) && request.organizationId === scope.organizationId) {
            first = false; hold.enter(); await hold.blocked
        }
        return await execute(request)
    }
    const db = await createRuntime({}, { persistence, size: 8 })
    try {
        assert.equal((await create(db, { uuid: 'gone', score: 1 })).success, true)
        await hold.started
        assert.equal((await db.execute({ ...scope, execute: 'object.delete', object: { uuid: 'gone' } })).success, true)
        await waitForIndex(db)
        assert.equal((await read(db, { score: 1 })).object.length, 0)
        const reuse = await db.execute({ ...scope, array: 'neighbor', execute: 'object.create', object: { uuid: 'gone', score: 3 } })
        assert.equal(reuse.success, true, reuse.error?.join('; '))
        await waitForIndex(db)
        hold.release()
        await waitForIdle(db)
        assert.equal(JSON.parse(persistence.readLeaf('gone')).object.score, 3)
        assert.equal(JSON.parse(persistence.readLeaf('gone')).object.score, 3)
    } finally { hold.release(); await db.close().catch(() => {}) }
})

test('DB close waits for in-flight and queued persistence writes to finish', async () => {
    const persistence = new MemoryDisk(), hold = gate()
    const access = persistence.access.bind(persistence)
    let active = 0, peak = 0, written = 0
    persistence.access = async request => {
        if (request.operation !== 'write') return await access(request)
        active++; peak = Math.max(peak, active)
        if (active === 16) hold.enter()
        await hold.blocked
        try { written++; return await access(request) } finally { active-- }
    }
    const db = await createRuntime({}, { persistence })
    try {
        await Promise.all(Array.from({ length: 32 }, (_, index) => db.execute({ ...scope,
            array: `items-${index}`, execute: 'object.create', object: { value: index } })))
        await hold.started
        assert.equal(peak, 16)
        assert.ok(Object.keys(persistence.queue).length > 0)
        let closed = false
        const closing = db.close().then(() => { closed = true })
        await new Promise(resolve => setImmediate(resolve))
        assert.equal(closed, false, 'DB close waits for adapter execution')
        const rejected = await create(db, { value: 'after-close-started' })
        assert.equal(rejected.success, false)
        assert.match(rejected.error[0], /DB is closing/)
        assert.ok(Object.keys(persistence.queue).length > 0)
        hold.release()
        await closing
        assert.ok(written >= 32)
        assert.equal(peak, 16)
        assert.equal(Object.keys(persistence.queue).length, 0)
    } finally { hold.release(); await db.close() }
})

test('a persistence failure leaves storage pending without blocking indexed reads or enabling harvesting', async () => {
    const persistence = new MemoryDisk(), fail = gate()
    const execute = persistence.access.bind(persistence)
    persistence.access = async request => {
        if (request.operation === 'write' && request.path.endsWith('/' + leafPath('failed')) && request.organizationId === scope.organizationId) {
            fail.enter(); throw new Error('test persistence failure')
        }
        return await execute(request)
    }
    const db = await createRuntime({}, { persistence })
    try {
        const created = await create(db, { uuid: 'failed', score: 4 })
        assert.equal(created.success, true)
        await fail.started
        await waitForIndex(db)
        assert.equal((await read(db, { score: 4 })).object.length, 1)
        assert.ok(db.pendingPersistenceCount > 0)
        assert.deepEqual(await db.trees.harvest({ organizationId: scope.organizationId, uuid: created.object[0].parent }), { count: 0 })
        const closing = db.close()
        fail.release()
        await assert.rejects(closing, /test persistence failure/)
    } finally { await db.close().catch(() => {}) }
})


test('Persistence receives leaf, branch and config data without the local backend', async () => {
    const received = []
    const persistence = createStorage(async request => {
        if (request.operation === 'read') return undefined
        if (request.operation === 'has') return false
        received.push(request)
        return true
    })
    const db = await createRuntime({}, { persistence, size: 4 })
    try {
        const created = await create(db, { value: 'persistence-only' })
        assert.equal(created.success, true)
        await waitForIdle(db)
        const primary = created.object[0].parent
        const changes = received.filter(request => request.primary === primary)
        assert.ok(changes.some(request => request.kind === 'leaf' && JSON.parse(request.data).object.value === 'persistence-only'))
        assert.ok(changes.some(request => request.kind === 'branch' && JSON.parse(request.data).entries))
        assert.ok(changes.some(request => request.kind === 'root' && JSON.parse(request.data).indexes?.length))
        assert.equal(Object.keys(persistence.queue).length, 0)
        const tree = await db.trees.get(scope.organizationId, primary)
        assert.equal(treeContexts.get(tree).canDrop, true, 'an absent Disk adds no storage blocker')
    } finally { await db.close() }
})

test('queued or failed deletes suppress older stored leaves through the same persistence interface', async () => {
    const persistence = new MemoryDisk(), hold = gate()
    const access = persistence.access.bind(persistence)
    persistence.access = async request => {
        if (request.operation === 'delete' && request.kind === 'leaf') { hold.enter(); await hold.blocked; throw Error('persistence unavailable') }
        return access(request)
    }
    const db = await createRuntime({}, { persistence })
    try {
        const created = await create(db, { uuid: 'external-delete', score: 7 })
        await waitForIdle(db)
        const primary = created.object[0].parent
        assert.equal((await db.execute({ ...scope, execute: 'object.delete', object: { uuid: 'external-delete' } })).success, true)
        await hold.started
        await waitForIndex(db)
        assert.ok(persistence.hasLeaf('external-delete'))
        assert.equal((await db.execute({ ...scope, execute: 'object.read', object: { uuid: 'external-delete' } })).object.length, 0)
        assert.deepEqual(await db.trees.harvest({ organizationId: scope.organizationId, uuid: primary }), { count: 0 })
        const closing = db.close()
        hold.release()
        await assert.rejects(closing, /persistence unavailable/)
        await assert.rejects(persistence.idle(), /persistence unavailable/)
        assert.equal(await persistence.execute({ ...persistence.queue[primary].leaf['external-delete'], operation: 'read' }), undefined)
    } finally { hold.release(); await db.close().catch(() => {}) }
})

test('leaf jobs reuse their scoped log address while queued and in flight', async () => {
    const scope = { organizationId: 'org.a', primary: 'tree', kind: 'leaf', operation: 'write', data: '{}' }
    const resolvedLogs = []
    const writes = []
    const disk = createStorage(undefined, {
        concurrency: 1,
        resolvePath(request) {
            const base = request.organizationId + '/' + request.primary
            if (request.kind === 'root') resolvedLogs.push(base)
            return base + '/' + request.uuid
        },
        logs: { async write(request, path) { writes.push(path) } }
    })
    disk.execute({ ...scope, uuid: 'a' })
    disk.execute({ ...scope, organizationId: 'org.b', uuid: 'b' })
    assert.equal(disk.queue.tree.size, 2)
    assert.deepEqual(Object.keys(disk.queue.tree), ['roots', 'root', 'branch', 'leaf'])
    await disk.idle()
    assert.deepEqual(writes, ['org.a/tree/a', 'org.b/tree/b'])
    assert.deepEqual(resolvedLogs, ['org.a/tree', 'org.b/tree'])
    assert.equal(disk.queue.tree, undefined)
})
