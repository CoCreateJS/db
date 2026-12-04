import test from 'node:test'
import assert from 'node:assert/strict'
import { Trees } from '../src/server/trees/index.js'
import { treeContexts } from '../src/server/trees/tree/context.js'

function fixture() {
    const persistence = { queue: Object.create(null), execute() {} }
    const store = new Trees({ persistence })
    return { store, persistence, async add(organizationId, uuid, weight) {
        const tree = await store.get(organizationId, uuid, { uuid, roots: { object: {} } })
        tree.weight = weight
        return tree
    } }
}

test('LFU selects live eligible Trees globally with UUID tie-breaking and no status snapshots', async () => {
    const { store, persistence, add } = fixture()
    try {
        await add('one', 'c', 2)
        await add('one', 'b', 2)
        await add('one', 'a', 2)
        await add('two', 'd', 1)
        const active = await add('two', 'active', 0)
        active.active++
        await add('one', 'queued', 0)
        persistence.queue.queued = { size: 1 }
        store.status = () => { throw Error('Selection must not allocate diagnostic snapshots') }
        assert.deepEqual(await store.harvest({ limit: 1 }), { count: 1 })
        assert.equal(store.organizations.get('two').trees.has('d'), false)
        assert.deepEqual(await store.harvest({ limit: 1 }), { count: 1 })
        assert.equal(store.organizations.get('one').trees.has('a'), false)
        assert.deepEqual(await store.harvest({ limit: 1 }), { count: 1 })
        assert.equal(store.organizations.get('one').trees.has('b'), false)
        assert.equal(store.organizations.get('one').trees.has('c'), true)
        assert.equal(store.organizations.get('one').trees.has('queued'), true)
        assert.equal(store.organizations.get('two').trees.has('active'), true)
    } finally { await store.close() }
})

test('scoped, targeted and limited harvesting retain their eligibility boundaries', async () => {
    const { store, persistence, add } = fixture()
    try {
        await add('one', 'hot', 20)
        await add('one', 'cold', 10)
        await add('two', 'other', 0)
        assert.deepEqual(await store.harvest({ organizationId: 'one', limit: 0 }), { count: 0 })
        assert.deepEqual(await store.harvest({ organizationId: 'one', limit: 1 }), { count: 1 })
        assert.equal(store.organizations.get('one').trees.has('cold'), false)
        assert.equal(store.organizations.get('two').trees.has('other'), true)
        persistence.queue.hot = { size: 1 }
        assert.deepEqual(await store.harvest({ organizationId: 'one', uuid: 'hot' }), { count: 0 })
        delete persistence.queue.hot
        assert.deepEqual(await store.harvest({ organizationId: 'one', uuid: 'hot', limit: 5 }), { count: 1 })
        assert.deepEqual(await store.harvest({ organizationId: 'one' }), { count: 0 })
        assert.equal(store.organizations.get('two').trees.has('other'), true)
        await assert.rejects(store.harvest({ limit: -1 }), /non-negative integer/)
    } finally { await store.close() }
})

test('unlimited harvesting scans each Tree once and never traverses its leaves', async () => {
    const { store, add } = fixture()
    let checks = 0
    try {
        for (let i = 0; i < 100; i++) {
            const tree = await add('one', `tree-${i}`, i)
            Object.defineProperty(treeContexts.get(tree), 'canDrop', { get() { checks++; return true } })
            Object.defineProperty(tree, 'leaves', { get() { throw Error('Harvesting must only drop the Tree reference') } })
        }
        assert.deepEqual(await store.harvest(), { count: 100 })
        assert.equal(checks, 100)
        assert.equal(store.organizations.get('one').trees.size, 0)
    } finally { await store.close() }
})
