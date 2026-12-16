import ClientDB from '../src/client/index.js'
import { request, transact } from '../src/client/store.js'

const output = document.querySelector('pre')
const equal = (actual, expected) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected))
        throw new Error(`Expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`)
}
const namespace = `DB.test.${crypto.randomUUID()}`
const config = { seeds: { object: {}, files: { uuid: 'files-root' } } }
const prefix = encodeURIComponent(namespace)
const scope = { organizationId: 'first', execute: 'db.object.read' }
let db

async function createLegacyConfig() {
    const opening = indexedDB.open(`${prefix}:config`, 1)
    opening.onupgradeneeded = () => opening.result.createObjectStore('config')
    const connection = await request(opening)
    try {
        await transact(connection, ['config'], 'readwrite', tx => request(
            tx.objectStore('config').put({ roots: { object: { uuid: 'legacy-object' }, files: { uuid: 'files-root' } } }, 'organization')))
    } finally { connection.close() }
}

async function ok(payload) {
    const result = await db.execute({ ...scope, ...payload })
    if (!result.success) throw new Error(result.error.join(', '))
    return result
}

async function run() {
    await createLegacyConfig()
    db = await ClientDB.init({ namespace, config })
    const create = object => ok({ execute: 'db.object.create', object })
    const read = (query, page = {}) => ok({ filter: { query, ...page } })
    const created = await create([{ score: 79 }, { score: 80 }, { uuid: 'middle', score: 85 }, { score: 90 }])
    const ids = created.object.map(leaf => leaf.uuid)
    equal(ids.every(uuid => typeof uuid === 'string' && uuid.length > 0), true)
    equal(new Set(ids).size, 4)
    equal((await ok({ object: { uuid: 'middle' } })).object[0].score, 85)
    equal((await ok({ object: { uuid: 'middle' }, organizationId: 'second' })).object, [])
    await ok({ execute: 'db.object.create', object: { uuid: 'middle', score: 50 }, organizationId: 'second' })
    await ok({ execute: 'db.files.create', files: { uuid: 'middle', score: 100 } })
    await ok({ execute: 'db.files.create', files: { uuid: 'middle', score: 30 }, organizationId: 'second' })
    equal((await ok({ execute: 'db.files.read', files: { uuid: 'middle' } })).files[0].score, 100)

    const legendDb = await request(indexedDB.open(`${prefix}:first:config`))
    let treeUuid
    try {
        equal([...legendDb.objectStoreNames], ['config'])
        const saved = await transact(legendDb, ['config'], 'readonly', tx =>
            request(tx.objectStore('config').get('organization')))
        treeUuid = saved.seeds.object.uuid
        equal(treeUuid, 'legacy-object')
        equal(Object.hasOwn(saved, 'roots'), false)
        equal(saved.seeds.files.uuid, 'files-root')
    } finally { legendDb.close() }

    const treeKey = encodeURIComponent(JSON.stringify([treeUuid, 'production', 'app', null]))
    const tree = await request(indexedDB.open(`${prefix}:first:tree:${treeKey}`))
    try {
        equal([...tree.objectStoreNames], ['branches', 'leaves'])
        const keys = await transact(tree, ['leaves', 'branches'], 'readonly', async tx => ({
            leaves: await request(tx.objectStore('leaves').getAllKeys()),
            score: await request(tx.objectStore('branches').getKey(
                IDBKeyRange.only(['score', 'number', 85, 'middle'])
            ))
        }))
        equal(keys.leaves.includes('middle'), true)
        equal(keys.score, ['score', 'number', 85, 'middle'])
    } finally { tree.close() }

    const bounds = { score: { $gte: 80, $lte: 90 } }
    const get = IDBObjectStore.prototype.get
    let leafReads = 0
    IDBObjectStore.prototype.get = function(key) {
        if (this.name === 'leaves') leafReads++
        return get.call(this, key)
    }
    try {
        const first = await read({ score: 85 }, { index: 0, limit: 2 })
        equal(first.object.map(leaf => leaf.score), [85])
        equal(first.filter.index, 1)
        equal(first.filter.count, 1)
        equal(leafReads, 1)
    } finally { IDBObjectStore.prototype.get = get }
    equal((await read(bounds, { startingIndex: 2, limit: 2, sort: [{ key: 'score', direction: 'asc' }] })).object.map(leaf => leaf.score), [90])
    equal((await read({ score: { $gt: 80, $lt: 90 } })).object.map(leaf => leaf.score), [85])
    equal((await read({ score: { $gt: 85, $lte: 85 } })).object, [])

    await ok({ execute: 'db.object.update', object: { uuid: 'middle', score: 95 } })
    equal((await read(bounds, { sort: [{ key: 'score', direction: 'asc' }] })).object.map(leaf => leaf.score), [80, 90])
    equal((await read({ score: 95 })).object.map(leaf => leaf.uuid), ['middle'])
    await ok({ execute: 'db.object.delete', object: { uuid: 'middle' } })
    equal((await read({ score: 95 })).object, [])

    const failed = await db.execute({ ...scope, execute: 'db.object.create',
        object: [{ uuid: 'rolled-back', score: 10 }, { uuid: ids[0], score: 200 }] })
    equal(failed.success, false)
    equal((await ok({ object: { uuid: 'rolled-back' } })).object, [])
    equal((await read({ score: 10 })).object, [])

    const contacts = { storage: 'dev', database: 'app', array: 'contacts' }
    await create([{ uuid: 'one', score: 5 }, { uuid: 'two', score: 5 }])
    const page = await read({ score: 5 }, { index: 6, limit: 1 })
    equal([page.filter.startingIndex, page.filter.index, page.filter.count], [6, 6, 2])
    await ok({ ...contacts, execute: 'db.object.create', object: [
        { uuid: 'replica', score: 9, team: 'b' }, { uuid: 'numeric-string', score: '12', team: 'b' },
        { uuid: 'other', score: 15, team: 'a' }
    ] })
    const query = { query: { score: { $gt: 8 }, team: 'b' }, sort: [{ key: 'team' }, { key: 'score', direction: 'desc' }], index: 1, limit: 1 }
    const selected = await ok({ ...contacts, execute: 'db.object.read', filter: query })
    equal([selected.object.map(leaf => leaf.uuid), selected.filter.index, selected.filter.count], [['replica'], 2, 2])
    equal((await ok({ ...contacts, array: 'files', filter: query })).object, [])
    const grouped = await ok({ ...contacts, execute: 'db.object.read', filter: {
        sort: [{ key: 'uuid', direction: 'asc' }], group: [{ key: 'team', limit: 1 }],
        limit: 1, key: { uuid: 1 }
    } })
    equal(grouped.object, [{ uuid: 'numeric-string' }])
    equal(grouped.filter.count, 2)
    await db.ingest({ ...contacts, organizationId: 'first', execute: 'db.object.read',
        success: true, filter: { key: { uuid: 1 } }, object: [{ uuid: 'replica' }] })
    equal((await ok({ ...contacts, object: { uuid: 'replica' } })).object[0].score, 9)
    const updated = await ok({ ...contacts, execute: 'db.object.update', object: { uuid: 'replica', $inc: { score: 2 } } })
    equal(updated.object[0].score, 11)
    const committed = { ...scope, ...contacts, execute: 'db.object.update', success: true,
        object: [{ ...updated.object[0], score: 19 }], $update: updated.$update }
    await db.ingest(committed)
    await db.ingest(committed)
    equal((await ok({ ...contacts, object: { uuid: 'replica' } })).object[0].score, 19)
    await db.ingest({ ...committed, execute: 'db.object.delete' })
    equal((await ok({ ...contacts, object: { uuid: 'replica' } })).object, [])

    await db.close()
    db = await ClientDB.init({ namespace, config })
    equal((await read(bounds, { sort: [{ key: 'score', direction: 'asc' }] })).object.map(leaf => leaf.score), [80, 90])
    equal((await ok({ execute: 'db.files.read', files: { uuid: 'middle' } })).files[0].score, 100)
    equal((await ok({ object: { uuid: 'middle' }, organizationId: 'second' })).object[0].score, 50)
}

try {
    await run()
    output.dataset.result = 'pass'
    output.textContent = 'PASS: seeds, isolated organizations and Trees, CRUD, indexed range pagination, rollback, and reopen'
} catch (error) {
    output.dataset.result = 'fail'
    output.textContent = error.stack ?? error.message
} finally {
    await db?.close()
    for (const { name } of await indexedDB.databases())
        if (name.startsWith(`${prefix}:`)) await request(indexedDB.deleteDatabase(name))
}
