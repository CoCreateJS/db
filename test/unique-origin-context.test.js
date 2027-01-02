import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import DB from '../src/server/index.js'
import { Tree } from '../src/server/trees/tree/index.js'
import { mutationOutcomes, treeContexts } from '../src/server/trees/tree/context.js'
import { compareMutationPrecedence } from '../src/server/trees/uniqueness.js'
import validateIndexes from '../src/server/trees/validators.js'

const scope = { storage: 'test', database: 'app', array: 'items' }

async function createTree(indexDefinitions = { slug: { unique: true } }) {
    const tree = new Tree()
    await tree.init({ uuid: 'unique-origin-tree', seeds: { object: {} }, persistenceSeeds: scope })
    tree.indexDefinitions = indexDefinitions
    return tree
}

test('Tree execution exposes trusted local and incoming origins to unique validation', async () => {
    const tree = await createTree()
    const context = treeContexts.get(tree)
    const calls = []
    const original = context.isUnique
    context.isUnique = async (...args) => {
        calls.push(args)
        return { slug: true }
    }
    try {
        const local = await tree.execute({ ...scope, execute: 'object.create', clientId: 'client-1',
            object: { uuid: 'origin-local', slug: 'local' } }, undefined, undefined, undefined,
        { participant: { serverId: 'server-local', workerId: 3 } })
        assert.equal(local.success, true, local.error?.join('; '))
        assert.deepEqual(calls[0][3].origin, {
            serverId: 'server-local', workerId: 3, by: 'client-1'
        })
        assert.equal(calls[0][3].incoming, false)
        assert.equal(calls[0][3].candidate.uuid, 'origin-local')

        const incoming = await tree.execute({ ...scope, execute: 'object.create',
            serverId: 'server-peer', workerId: 8, clientId: 'peer-client',
            object: { uuid: 'origin-incoming', slug: 'incoming' } }, undefined, undefined, undefined,
        { participant: { serverId: 'server-local', workerId: 3 } })
        assert.equal(incoming.success, true, incoming.error?.join('; '))
        assert.deepEqual(calls[1][3].origin, {
            serverId: 'server-peer', workerId: 8, by: 'peer-client'
        })
        assert.equal(calls[1][3].incoming, true)
        assert.equal(calls[1][3].participant.serverId, 'server-local')
    } finally {
        context.isUnique = original
        await tree.close()
    }
})

test('unique validation receives the existing per-UUID pending-origin accessor', async () => {
    const tree = await createTree()
    const context = treeContexts.get(tree)
    const original = context.isUnique
    const originalPendingOrigin = context.pendingOrigin
    const pendingOrigin = { serverId: 'server-local', workerId: 3, by: 'client-pending' }
    let observedOrigin
    context.pendingOrigin = uuid => uuid === 'origin-pending' ? pendingOrigin : originalPendingOrigin(uuid)
    context.isUnique = async (...args) => {
        if (args[3].candidate.uuid === 'origin-pending-check')
            observedOrigin = args[3].pendingOrigin('origin-pending')
        return { slug: true }
    }
    try {
        const first = await tree.execute({ ...scope, execute: 'object.create', clientId: 'client-pending',
            object: { uuid: 'origin-pending', slug: 'pending' } }, undefined, undefined, undefined,
        { participant: { serverId: 'server-local', workerId: 3 } })
        assert.equal(first.success, true, first.error?.join('; '))
        const second = await tree.execute({ ...scope, execute: 'object.create', clientId: 'client-check',
            object: { uuid: 'origin-pending-check', slug: 'pending-check' } }, undefined, undefined, undefined,
        { participant: { serverId: 'server-local', workerId: 3 } })
        assert.equal(second.success, true, second.error?.join('; '))
        assert.deepEqual(observedOrigin, {
            serverId: 'server-local', workerId: 3, by: 'client-pending'
        })
    } finally {
        context.isUnique = original
        context.pendingOrigin = originalPendingOrigin
        await tree.close()
    }
})

test('incoming unique validation reads local filesystem resources without Awareness retrieval', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-unique-local-only-'))
    let awarenessLookups = 0
    const sent = []
    const send = async request => { sent.push(request); return { success: true } }
    send.getAwareness = async () => { awarenessLookups++; return [] }
    const server = { id: 'unique-local-server', workerId: 2, organizationId: 'unique-local-org', send }
    const storageScope = { organizationId: server.organizationId, storage: 'test', database: 'app', array: 'contacts' }
    const options = { prompt: false, config: { persistence: { path: directory } } }
    let db
    try {
        db = await DB.init(server, options)
        const array = await db.execute({ ...storageScope, execute: 'db.array.create',
            array: { name: 'contacts', indexes: { email: { unique: true } } } }, { send: false })
        assert.equal(array.success, true, array.error?.join('; '))
        const created = await db.execute({ ...storageScope, execute: 'db.object.create',
            object: { uuid: 'unique-local-existing', email: 'same@example.test' } }, { send: false })
        assert.equal(created.success, true, created.error?.join('; '))
        await db.persistence.idle()
        await db.trees.close()
        db = await DB.init(server, options)
        awarenessLookups = 0
        sent.length = 0

        const incoming = await db.execute({ ...storageScope, execute: 'db.object.create',
            serverId: 'forwarding-peer', workerId: 9,
            object: { uuid: 'unique-local-incoming', email: 'same@example.test' } })

        assert.equal(incoming.success, false)
        assert.match(incoming.error.join('; '), /email must be unique/)
        assert.equal(awarenessLookups, 0, 'incoming uniqueness validation must not query Awareness')
        assert.deepEqual(sent, [], 'a rejected conflict must not propagate a mutation')
        assert.deepEqual([...mutationOutcomes.get(incoming)], [])
        assert.equal(mutationOutcomes.get(incoming).validationConflicts[0].uuid, 'unique-local-existing')
        const stored = await db.execute({ ...storageScope, execute: 'db.object.read',
            object: { uuid: 'unique-local-existing' } }, { send: false })
        assert.equal(stored.success, true, stored.error?.join('; '))
        assert.equal(stored.object[0].email, 'same@example.test')
        const rejected = await db.execute({ ...storageScope, execute: 'db.object.read',
            object: { uuid: 'unique-local-incoming' } }, { send: false })
        assert.equal(rejected.success, true, rejected.error?.join('; '))
        assert.deepEqual(rejected.object, [])
    } finally {
        if (db) {
            await db.trees.close()
            await db.persistence?.idle()
        }
        await rm(directory, { recursive: true, force: true })
    }
})

test('incoming conflicts reject before mutation and retain internal precedence diagnostics', async () => {
    const tree = await createTree()
    try {
        const existing = await tree.execute({ ...scope, execute: 'object.create',
            object: { uuid: 'conflict-existing', slug: 'occupied', created: { on: 200 } } })
        assert.equal(existing.success, true, existing.error?.join('; '))
        await treeContexts.get(tree).awaitIndex(await tree.leaves.get('conflict-existing'))

        const incoming = await tree.execute({ ...scope, execute: 'object.create', serverId: 'peer-server', workerId: 8,
            object: { uuid: 'conflict-incoming', slug: 'occupied', created: { on: 100 } } }, undefined, undefined, undefined,
        { participant: { serverId: 'local-server', workerId: 3 }, runLocalOnly: callback => callback() })

        assert.equal(incoming.success, false)
        assert.match(incoming.error.join('; '), /slug must be unique/)
        assert.equal(await tree.leaves.get('conflict-incoming'), undefined)
        assert.equal((await tree.leaves.get('conflict-existing')).slug, 'occupied')
        const outcomes = mutationOutcomes.get(incoming)
        assert.deepEqual([...outcomes], [])
        assert.deepEqual(outcomes.validationConflicts.map(({ uuid, timestamp, precedence }) => ({ uuid, timestamp, precedence })), [
            { uuid: 'conflict-existing', timestamp: 200,
                precedence: { status: 'determined', winner: 'incoming', by: 'timestamp' } }
        ])
    } finally { await tree.close() }
})

test('incoming update excludes its own UUID from the local unique read', async () => {
    const tree = await createTree()
    try {
        const created = await tree.execute({ ...scope, execute: 'object.create',
            object: { uuid: 'conflict-self', slug: 'self-value' } })
        assert.equal(created.success, true, created.error?.join('; '))
        await treeContexts.get(tree).awaitIndex(await tree.leaves.get('conflict-self'))
        const updated = await tree.execute({ ...scope, execute: 'object.update', serverId: 'peer-server', workerId: 8,
            object: { uuid: 'conflict-self', slug: 'self-value' } }, undefined, undefined, undefined,
        { participant: { serverId: 'local-server', workerId: 3 }, runLocalOnly: callback => callback() })
        assert.equal(updated.success, true, updated.error?.join('; '))
        assert.deepEqual(mutationOutcomes.get(updated).validationConflicts, undefined)
    } finally { await tree.close() }
})

test('incoming update conflicts use the incoming updated timestamp and do not mutate the target', async () => {
    const tree = await createTree()
    try {
        for (const object of [
            { uuid: 'update-conflict-owner', slug: 'occupied', created: { on: 200 } },
            { uuid: 'update-conflict-target', slug: 'available', created: { on: 10 } }
        ]) {
            const created = await tree.execute({ ...scope, execute: 'object.create', object })
            assert.equal(created.success, true, created.error?.join('; '))
            await treeContexts.get(tree).awaitIndex(await tree.leaves.get(object.uuid))
        }
        const response = await tree.execute({ ...scope, execute: 'object.update', serverId: 'peer-server', workerId: 8,
            object: { uuid: 'update-conflict-target', slug: 'occupied', updated: { on: 100 } } }, undefined, undefined, undefined,
        { participant: { serverId: 'local-server', workerId: 3 }, runLocalOnly: callback => callback() })
        assert.equal(response.success, false)
        assert.equal((await tree.leaves.get('update-conflict-target')).slug, 'available')
        const conflicts = mutationOutcomes.get(response).validationConflicts
        assert.deepEqual(conflicts.map(({ uuid, timestamp, precedence }) => ({ uuid, timestamp, precedence })), [
            { uuid: 'update-conflict-owner', timestamp: 200,
                precedence: { status: 'determined', winner: 'incoming', by: 'timestamp' } }
        ])
    } finally { await tree.close() }
})

test('incoming upsert creation rejects a local unique conflict without an outcome', async () => {
    const tree = await createTree()
    try {
        const existing = await tree.execute({ ...scope, execute: 'object.create',
            object: { uuid: 'upsert-conflict-owner', slug: 'occupied' } })
        assert.equal(existing.success, true, existing.error?.join('; '))
        await treeContexts.get(tree).awaitIndex(await tree.leaves.get('upsert-conflict-owner'))
        const response = await tree.execute({ ...scope, execute: 'object.update', upsert: true,
            serverId: 'peer-server', workerId: 8,
            object: { uuid: 'upsert-conflict-incoming', slug: 'occupied', created: { on: 1 } } }, undefined, undefined, undefined,
        { participant: { serverId: 'local-server', workerId: 3 }, runLocalOnly: callback => callback() })
        assert.equal(response.success, false)
        assert.equal(await tree.leaves.get('upsert-conflict-incoming'), undefined)
        assert.deepEqual([...mutationOutcomes.get(response)], [])
        assert.equal(mutationOutcomes.get(response).validationConflicts[0].uuid, 'upsert-conflict-owner')
    } finally { await tree.close() }
})

test('precedence compares timestamp, server UUID7, then numerical worker ID conservatively', () => {
    const participant = (serverId, workerId) => ({ object: { created: { on: 5 } }, origin: { serverId, workerId }, participantKnown: true })
    const a = '018f0000-0000-7000-8000-000000000001'
    const b = '018f0000-0000-7000-8000-000000000002'
    assert.deepEqual(compareMutationPrecedence(
        { object: { created: { on: 1 } } }, { object: { created: { on: 2 } } }),
    { status: 'determined', winner: 'incoming', by: 'timestamp' })
    assert.deepEqual(compareMutationPrecedence(participant(a, 8), participant(b, 1)),
        { status: 'determined', winner: 'incoming', by: 'serverId' })
    assert.deepEqual(compareMutationPrecedence(participant(a, 2), participant(a, 10)),
        { status: 'determined', winner: 'incoming', by: 'workerId' })
    assert.deepEqual(compareMutationPrecedence(
        { object: { created: { on: 5 } }, origin: { serverId: a, workerId: 1 }, participantKnown: false },
        participant(b, 2)), { status: 'undetermined', reason: 'origin-participant-unverified' })
    assert.deepEqual(compareMutationPrecedence(participant('not-a-uuid7', 1), participant(b, 2)),
        { status: 'undetermined', reason: 'server-uuid7-unavailable' })
    assert.deepEqual(compareMutationPrecedence(participant(a, undefined), participant(a, 2)),
        { status: 'undetermined', reason: 'worker-id-unavailable' })
    assert.deepEqual(compareMutationPrecedence(
        { object: { created: { on: 'invalid' } } }, { object: { created: { on: 5 } } }),
    { status: 'undetermined', reason: 'timestamp-unavailable' })
})

test('incoming conflict inspection retains every matching UUID and available pending origin', async () => {
    const tree = await createTree()
    const original = tree.execute
    const pending = { serverId: 'local-server', workerId: 3, by: 'local-client' }
    try {
        tree.execute = async request => {
            assert.equal(request.filter.limit, 0)
            assert.equal(request.filter.key, undefined)
            return { success: true, object: [
                { uuid: 'conflict-one', slug: 'shared', created: { on: 9 } },
                { uuid: 'conflict-two', slug: 'shared', created: { on: 8 } }
            ] }
        }
        const result = await tree.isUnique({ slug: 'shared' }, undefined, scope, {
            incoming: true, origin: { serverId: 'peer-server', workerId: 8 },
            participant: { serverId: 'local-server', workerId: 3 },
            candidate: { uuid: 'candidate', slug: 'shared', created: { on: 7 } },
            pendingOrigin: uuid => uuid === 'conflict-one' ? pending : undefined,
            runLocalOnly: callback => callback()
        })
        assert.equal(result.slug, false)
        assert.deepEqual(result.conflicts.map(conflict => conflict.uuid), ['conflict-one', 'conflict-two'])
        assert.equal(result.conflicts[0].origin, pending)
        assert.deepEqual(result.conflicts.map(conflict => conflict.precedence), [
            { status: 'determined', winner: 'incoming', by: 'timestamp' },
            { status: 'determined', winner: 'incoming', by: 'timestamp' }
        ])
    } finally {
        tree.execute = original
        await tree.close()
    }
})

test('unique validation reuses index value equality and skips unchanged nested values', async () => {
    let reads = 0
    const definitions = { 'profile.email': { unique: true } }
    const isUnique = async unique => {
        reads++
        assert.deepEqual(Object.keys(unique), ['profile.email'])
        return { 'profile.email': true }
    }
    const created = await validateIndexes({ profile: { email: 'one@example.test' } }, definitions, { isUnique })
    assert.deepEqual(created, [])
    assert.equal(created.affectedUniqueIndex, true)
    assert.equal(reads, 1)

    const unchanged = await validateIndexes({ profile: { email: 'one@example.test', name: 'Updated' } }, definitions,
        { previous: { profile: { email: 'one@example.test', name: 'Before' } }, isUnique })
    assert.deepEqual(unchanged, [])
    assert.equal(unchanged.affectedUniqueIndex, false)
    assert.equal(reads, 1)

    const changed = await validateIndexes({ profile: { email: 'two@example.test' } }, definitions,
        { previous: { profile: { email: 'one@example.test' } }, isUnique })
    assert.deepEqual(changed, [])
    assert.equal(changed.affectedUniqueIndex, true)
    assert.equal(reads, 2)

    const removed = await validateIndexes({ profile: {} }, definitions,
        { previous: { profile: { email: 'two@example.test' } }, isUnique })
    assert.deepEqual(removed, [])
    assert.equal(removed.affectedUniqueIndex, true)
    assert.equal(reads, 2, 'removal changes the index without requiring a uniqueness read')

    const absent = await validateIndexes({ profile: {} }, definitions, { isUnique })
    assert.deepEqual(absent, [])
    assert.equal(absent.affectedUniqueIndex, false)
    assert.equal(reads, 2)
})

test('unique-affecting create, update, removal and upsert automatically await indexing', async () => {
    const tree = await createTree()
    const context = treeContexts.get(tree)
    const actualAwaitIndex = context.awaitIndex
    const waited = []
    context.awaitIndex = async leaf => { waited.push(leaf.uuid); return actualAwaitIndex(leaf) }
    const uniqueReads = []
    const actualIsUnique = context.isUnique
    context.isUnique = async (...args) => { uniqueReads.push(args[0]); return actualIsUnique(...args) }
    try {
        const ordinary = await tree.execute({ ...scope, execute: 'object.create',
            object: { uuid: 'await-ordinary', label: 'ordinary' } })
        assert.equal(ordinary.success, true, ordinary.error?.join('; '))
        assert.deepEqual(waited, [], 'create without a defined unique value keeps asynchronous indexing')

        const introduced = await tree.execute({ ...scope, execute: 'object.update',
            object: { uuid: 'await-ordinary', slug: 'introduced' } })
        assert.equal(introduced.success, true, introduced.error?.join('; '))
        assert.deepEqual(waited, ['await-ordinary'], 'introducing a unique value waits for index insertion')
        waited.length = 0
        uniqueReads.length = 0

        const created = await tree.execute({ ...scope, execute: 'object.create',
            object: { uuid: 'await-unique', slug: 'one', label: 'first' } })
        assert.equal(created.success, true, created.error?.join('; '))
        assert.deepEqual(waited, ['await-unique'])
        assert.equal(uniqueReads.length, 1)
        waited.length = 0
        uniqueReads.length = 0

        const unchanged = await tree.execute({ ...scope, execute: 'object.update',
            object: { uuid: 'await-unique', slug: 'one', label: 'second' } })
        assert.equal(unchanged.success, true, unchanged.error?.join('; '))
        assert.deepEqual(waited, [], 'an unchanged unique value does not trigger a wait')
        assert.equal(uniqueReads.length, 0, 'an unchanged unique value does not query uniqueness')

        const changed = await tree.execute({ ...scope, execute: 'object.update',
            object: { uuid: 'await-unique', slug: 'two' } })
        assert.equal(changed.success, true, changed.error?.join('; '))
        assert.deepEqual(waited, ['await-unique'])
        assert.equal(uniqueReads.length, 1)
        waited.length = 0
        uniqueReads.length = 0

        const removed = await tree.execute({ ...scope, execute: 'object.update',
            object: { uuid: 'await-unique', $update: { $unset: { slug: true } } } })
        assert.equal(removed.success, true, removed.error?.join('; '))
        assert.deepEqual(waited, ['await-unique'], 'removing an indexed value waits for index removal')
        assert.equal(uniqueReads.length, 0, 'removing an indexed value needs no uniqueness read')
        waited.length = 0

        const upsertCreate = await tree.execute({ ...scope, execute: 'object.update', upsert: true,
            object: { uuid: 'await-upsert-create', slug: 'three' } })
        assert.equal(upsertCreate.success, true, upsertCreate.error?.join('; '))
        assert.deepEqual(waited, ['await-upsert-create'])
        waited.length = 0

        const upsertUnchanged = await tree.execute({ ...scope, execute: 'object.update', upsert: true,
            object: { uuid: 'await-upsert-create', slug: 'three', label: 'same' } })
        assert.equal(upsertUnchanged.success, true, upsertUnchanged.error?.join('; '))
        assert.deepEqual(waited, [], 'upsert-update inherits unchanged-value behavior')

        const upsertChanged = await tree.execute({ ...scope, execute: 'object.update', upsert: true,
            object: { uuid: 'await-upsert-create', slug: 'four' } })
        assert.equal(upsertChanged.success, true, upsertChanged.error?.join('; '))
        assert.deepEqual(waited, ['await-upsert-create'], 'upsert-update inherits changed-value waiting')
        waited.length = 0

        const explicit = await tree.execute({ ...scope, execute: 'object.update', awaitIndex: true,
            object: { uuid: 'await-upsert-create', label: 'explicit' } })
        assert.equal(explicit.success, true, explicit.error?.join('; '))
        assert.deepEqual(waited, ['await-upsert-create'], 'explicit awaitIndex remains effective')
    } finally {
        context.awaitIndex = actualAwaitIndex
        context.isUnique = actualIsUnique
        await tree.close()
    }
})

test('automatic unique waits cover every output Leaf and preserve incoming conflict handling', async () => {
    const tree = await createTree()
    const context = treeContexts.get(tree)
    const actualAwaitIndex = context.awaitIndex
    const waited = []
    context.awaitIndex = async leaf => { waited.push(leaf.uuid); return actualAwaitIndex(leaf) }
    try {
        const batch = await tree.execute({ ...scope, execute: 'object.create', object: [
            { uuid: 'await-batch-unique', slug: 'batch' },
            { uuid: 'await-batch-ordinary', label: 'ordinary' }
        ] })
        assert.equal(batch.success, true, batch.error?.join('; '))
        assert.deepEqual(waited.sort(), ['await-batch-ordinary', 'await-batch-unique'])
        waited.length = 0

        const conflict = await tree.execute({ ...scope, execute: 'object.create', serverId: 'peer-server', workerId: 8,
            object: { uuid: 'await-incoming-conflict', slug: 'batch' } }, undefined, undefined, undefined,
        { participant: { serverId: 'local-server', workerId: 3 }, runLocalOnly: callback => callback() })
        assert.equal(conflict.success, false)
        assert.deepEqual(waited, [], 'rejected incoming conflicts do not wait for indexing')

        const incoming = await tree.execute({ ...scope, execute: 'object.create', serverId: 'peer-server', workerId: 8,
            object: { uuid: 'await-incoming-clear', slug: 'clear' } }, undefined, undefined, undefined,
        { participant: { serverId: 'local-server', workerId: 3 }, runLocalOnly: callback => callback() })
        assert.equal(incoming.success, true, incoming.error?.join('; '))
        assert.deepEqual(waited, ['await-incoming-clear'])
    } finally {
        context.awaitIndex = actualAwaitIndex
        await tree.close()
    }
})

test('automatic unique waits recognize nested indexed paths', async () => {
    const tree = await createTree({ 'profile.email': { unique: true } })
    const context = treeContexts.get(tree)
    const actualAwaitIndex = context.awaitIndex
    const waited = []
    context.awaitIndex = async leaf => { waited.push(leaf.uuid); return actualAwaitIndex(leaf) }
    try {
        const created = await tree.execute({ ...scope, execute: 'object.create', object: {
            uuid: 'await-nested', profile: { email: 'one@example.test', name: 'First' }
        } })
        assert.equal(created.success, true, created.error?.join('; '))
        assert.deepEqual(waited, ['await-nested'])
        waited.length = 0

        const unchanged = await tree.execute({ ...scope, execute: 'object.update', object: {
            uuid: 'await-nested', profile: { email: 'one@example.test', name: 'Second' }
        } })
        assert.equal(unchanged.success, true, unchanged.error?.join('; '))
        assert.deepEqual(waited, [])

        const changed = await tree.execute({ ...scope, execute: 'object.update', object: {
            uuid: 'await-nested', profile: { email: 'two@example.test' }
        } })
        assert.equal(changed.success, true, changed.error?.join('; '))
        assert.deepEqual(waited, ['await-nested'])
    } finally {
        context.awaitIndex = actualAwaitIndex
        await tree.close()
    }
})
