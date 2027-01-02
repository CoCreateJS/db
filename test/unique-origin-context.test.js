import test from 'node:test'
import assert from 'node:assert/strict'
import { Tree } from '../src/server/trees/tree/index.js'
import { treeContexts } from '../src/server/trees/tree/context.js'

const scope = { storage: 'test', database: 'app', array: 'items' }

async function createTree() {
    const tree = new Tree()
    await tree.init({ uuid: 'unique-origin-tree', seeds: { object: {} }, persistenceSeeds: scope })
    tree.indexDefinitions = { slug: { unique: true } }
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
    let observedOrigin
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
        await tree.close()
    }
})
