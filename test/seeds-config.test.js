import test from 'node:test'
import assert from 'node:assert/strict'
import { createOrganization } from '../test-support/tree.mjs'
import { Trees } from '../src/server/trees/index.js'
import { emptyPersistence } from '../src/server/persistence/index.js'
import { MemoryDisk } from '../test-support/memory-disk.mjs'

const unresolved = () => ({
    storage: {},
    database: { parent: 'storage' },
    apis: { parent: 'database' },
    files: {}
})

test('organization retains named Seed definitions and parent names', async () => {
    const organization = await createOrganization(new Trees(), 'seeds-contract', { seeds: unresolved() })

    const seeds = organization.seeds
    assert.deepEqual(Object.keys(seeds), ['storage', 'database', 'apis', 'files'])
    assert.deepEqual(seeds, unresolved())
    assert.equal(seeds.storage.parent, undefined)
    assert.equal(seeds.database.parent, 'storage')
    assert.equal(seeds.apis.parent, 'database')
    assert.equal(seeds.files.parent, undefined)
    assert.deepEqual(organization.db.seeds.get(), seeds)
    assert.equal('config' in organization, false)
})

test('organization rejects unknown and cyclic seed parents', async () => {
    const trees = new Trees()
    const initialize = seeds => createOrganization(trees, 'invalid-seeds', { seeds })
    await assert.rejects(initialize({ database: { parent: 'missing' } }), /Unknown parent seed/)
    await assert.rejects(initialize({ storage: { uuid: 'old-structural-id' } }), /Seed storage must contain only parent/)
    await assert.rejects(initialize({
        storage: { parent: 'database' },
        database: { parent: 'storage' }
    }), /Cyclic seed configuration/)
})

test('flat seed entries preserve named parent creation and CRUD resolution', async () => {
    const organizationId = 'flat-seed-crud'
    const trees = new Trees({ persistence: emptyPersistence })
    const organization = await createOrganization(trees, organizationId, { seeds: {
        storage: {},
        database: { parent: 'storage' },
        array: { parent: 'database' },
        object: { parent: 'array' },
        index: { parent: 'array' }
    } })

    try {
        const envelope = {
            organizationId: organizationId,
            storage: 'production',
            database: 'app',
            array: 'products',
            execute: 'object.create',
            object: { value: 'kept' }
        }
        const created = await organization.db.execute(envelope)
        assert.equal(created.success, true, created.error?.join('; '))
        assert.equal(created.object[0].value, 'kept')

        const read = await organization.db.execute({ ...envelope, execute: 'object.read', object: { uuid: created.object[0].uuid } })
        assert.equal(read.success, true, read.error?.join('; '))
        assert.equal(read.object[0].value, 'kept')
        assert.equal(organization.seeds.database.parent, 'storage')
        await assert.rejects(organization.db.seeds.execute({ operation: 'set', path: 'object', data: undefined }), /occupied seed/)

        await organization.db.seeds.execute({ operation: 'set', path: 'event', data: { parent: 'array' } })
        const event = await organization.db.execute({
            organizationId: organizationId, storage: 'production', database: 'app', array: 'products',
            execute: 'event.create', event: { name: 'created-through-new-seed' }
        })
        assert.equal(event.success, true, event.error?.join('; '))
        assert.deepEqual(organization.seeds.event, { parent: 'array' })
    } finally {
        await trees.close(organizationId)
    }
})

test('persisted seeds re-enter structural branches without a separate leaf catalog', async () => {
    const organizationId = 'cold-flat-seeds'
    const persistence = new MemoryDisk()
    const seeds = {
        storage: {}, database: { parent: 'storage' }, array: { parent: 'database' },
        object: { parent: 'array' }, index: { parent: 'array' }
    }
    const start = async () => {
        const trees = new Trees({ persistence })
        const organization = await createOrganization(trees, organizationId, { seeds })
        return { organization, trees }
    }

    let { organization, trees } = await start()
    const created = await organization.db.execute({
        organizationId: organizationId, storage: 'main', database: 'app', array: 'items',
        execute: 'object.create', object: { uuid: 'cold-item', value: 42 }
    })
    assert.equal(created.success, true, created.error?.join('; '))
    assert.deepEqual(organization.seeds, seeds)
    const namedTreeIds = [...trees.organizations.get(organizationId).trees.keys()]
    assert.ok(namedTreeIds.includes(`${organizationId}/storage/sprout.json`))
    assert.ok(namedTreeIds.includes(`${organizationId}/main/database/sprout.json`))
    assert.ok(namedTreeIds.includes(`${organizationId}/main/app/array/sprout.json`))
    assert.ok(namedTreeIds.includes(`${organizationId}/main/app/items/sprout.json`))
    await trees.close()
    await persistence.idle()

    ;({ organization, trees } = await start())
    const read = await organization.db.execute({ organizationId: organizationId, execute: 'object.read', object: { uuid: 'cold-item' } })
    assert.equal(read.success, true, read.error?.join('; '))
    assert.equal(read.object[0].value, 42)
    assert.deepEqual(organization.seeds, seeds)
    assert.equal(read.object[0].uuid, 'cold-item')
    assert.equal(read.object[0].parent, created.object[0].parent)
    assert.deepEqual([...trees.organizations.get(organizationId).trees.keys()], namedTreeIds)
    await trees.close()
})

test('independent DB instances resolve the same named Sprout and preserve Leaf identity', async () => {
    const organizationId = 'independent-named-sprout'
    const persistence = new MemoryDisk()
    const seeds = {
        storage: {}, database: { parent: 'storage' }, array: { parent: 'database' }, object: { parent: 'array' }
    }
    const start = async () => {
        const trees = new Trees({ persistence })
        const organization = await createOrganization(trees, organizationId, { seeds })
        return { organization, trees }
    }

    let { organization, trees } = await start()
    const created = await organization.db.execute({
        organizationId, storage: 'production', database: 'app', array: 'items',
        execute: 'object.create', object: { uuid: 'independent-leaf', value: 'retained' }
    })
    assert.equal(created.success, true, created.error?.join('; '))
    const sprout = `${organizationId}/production/app/items/sprout.json`
    assert.ok(trees.organizations.get(organizationId).trees.has(sprout))
    await trees.close()
    await persistence.idle()

    ;({ organization, trees } = await start())
    try {
        const read = await organization.db.execute({
            organizationId, storage: 'production', database: 'app', array: 'items',
            execute: 'object.read', object: { uuid: 'independent-leaf' }
        })
        assert.equal(read.success, true, read.error?.join('; '))
        assert.equal(read.object[0].uuid, created.object[0].uuid)
        assert.equal(read.object[0].parent, created.object[0].parent)
        assert.ok(trees.organizations.get(organizationId).trees.has(sprout))
        assert.deepEqual([...trees.organizations.get(organizationId).trees.keys()], [
            `${organizationId}/storage/sprout.json`,
            `${organizationId}/production/database/sprout.json`,
            `${organizationId}/production/app/array/sprout.json`,
            sprout
        ])
    } finally { await trees.close() }
})

test('named Sprout identities isolate identical array names across storage and database scopes', async () => {
    const organizationId = 'named-sprout-scopes'
    const trees = new Trees({ persistence: emptyPersistence })
    const organization = await createOrganization(trees, organizationId, { seeds: {
        storage: {}, database: { parent: 'storage' }, array: { parent: 'database' }, object: { parent: 'array' }
    } })
    const create = (storage, database) => organization.db.execute({
        organizationId, storage, database, array: 'items', execute: 'object.create', object: { value: storage + '/' + database }
    })
    try {
        const first = await create('production', 'app')
        const second = await create('development', 'app')
        const third = await create('production', 'docs')
        for (const result of [first, second, third]) assert.equal(result.success, true, result.error?.join('; '))
        const ids = [...trees.organizations.get(organizationId).trees.keys()]
        const sproutIds = ids.filter(id => id.endsWith('/sprout.json'))
        assert.equal(new Set(sproutIds).size, sproutIds.length)
        assert.ok(ids.includes(`${organizationId}/production/app/items/sprout.json`))
        assert.ok(ids.includes(`${organizationId}/development/app/items/sprout.json`))
        assert.ok(ids.includes(`${organizationId}/production/docs/items/sprout.json`))
        const values = [first.object[0], second.object[0], third.object[0]]
        assert.equal(new Set(values.map(value => value.uuid)).size, 3)
        assert.ok(values.every(value => typeof value.parent === 'string' && value.parent.length > 0))
    } finally { await trees.close(organizationId) }
})

test('Tree index changes carry field keys with their named Sprout scope', async () => {
    const organizationId = 'field-scoped-tree-persistence'
    const requests = []
    const persistence = {
        async execute(request) {
            requests.push({ ...request })
            return request.operation === 'read' ? undefined : { accepted: true }
        },
        async idle() {}
    }
    const trees = new Trees({ persistence })
    const organization = await createOrganization(trees, organizationId, { seeds: {
        storage: {}, database: { parent: 'storage' }, array: { parent: 'database' },
        object: { parent: 'array' }, index: { parent: 'array' }
    } })
    const field = 'profile.addresses[0].postalCode'
    try {
        const created = await organization.db.execute({
            organizationId, storage: 'production', database: 'app', array: 'contacts',
            execute: 'object.create', object: { profile: { addresses: [{ postalCode: 'A1' }] } }
        })
        assert.equal(created.success, true, created.error?.join('; '))
        await trees.close(organizationId)
        for (const kind of ['root', 'branch']) {
            const request = requests.find(value => value.kind === kind && value.key === field)
            assert.ok(request, `expected a ${kind} write for ${field}`)
            assert.deepEqual(request.seeds, { storage: 'production', database: 'app', array: 'contacts' })
            assert.equal(request.seed, `${organizationId}/production/app/contacts/sprout.json`)
        }
    } finally { await trees.close(organizationId) }
})
