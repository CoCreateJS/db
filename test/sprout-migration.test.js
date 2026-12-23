import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rename, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import DB from '../src/server/index.js'
import { databaseRuntimes } from '../src/server/context.js'

// This copied fixture simulates the two legacy filenames, then applies the documented
// one-time path-only migration. UUIDs, payloads, and the rest of the hierarchy stay fixed.
test('representative legacy Seed files migrate by rename and restore without CRUD replay', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-sprout-migration-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const scope = { organizationId: 'migration-org', storage: 'test', database: 'app', array: 'items' }
    const start = async () => {
        const db = await DB.init({}, { prompt: false, config: { persistence: { path: directory } } })
        return { db, runtime: databaseRuntimes.get(db) }
    }
    let { db, runtime } = await start()
    const created = await db.execute({ ...scope, execute: 'object.create', object: { uuid: 'migration-leaf', value: 17 } })
    assert.equal(created.success, true, created.error?.join('; '))
    const parent = created.object[0].parent
    await runtime.persistence.idle()
    await runtime.trees.close()

    const org = join(directory, scope.organizationId)
    const tree = join(org, parent)
    await rename(join(org, 'sprouts.json'), join(org, 'seeds.json'))
    await rename(join(tree, 'sprout.json'), join(tree, 'seed.json'))
    const identityBefore = JSON.parse(await readFile(join(org, 'seeds.json'), 'utf8'))
    const treeBefore = JSON.parse(await readFile(join(tree, 'seed.json'), 'utf8'))

    // Migration step: atomic same-directory renames only; no DB requests or index rebuild.
    await rename(join(org, 'seeds.json'), join(org, 'sprouts.json'))
    await rename(join(tree, 'seed.json'), join(tree, 'sprout.json'))
    assert.deepEqual(JSON.parse(await readFile(join(org, 'sprouts.json'), 'utf8')), identityBefore)
    assert.deepEqual(JSON.parse(await readFile(join(tree, 'sprout.json'), 'utf8')), treeBefore)

    ;({ db, runtime } = await start())
    try {
        const restored = await db.execute({ ...scope, execute: 'object.read', object: { uuid: 'migration-leaf' } })
        assert.equal(restored.success, true, restored.error?.join('; '))
        assert.equal(restored.object[0].uuid, 'migration-leaf')
        assert.equal(restored.object[0].parent, parent)
        assert.equal(restored.object[0].value, 17)
    } finally { await runtime.trees.close() }
})
