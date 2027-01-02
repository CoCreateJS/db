import test from 'node:test'
import assert from 'node:assert/strict'
import { Trees } from '../src/server/trees/index.js'
import { treeContexts } from '../src/server/trees/tree/context.js'

function fixture() {
    const persistence = { async execute() {} }
    const store = new Trees({ persistence })
    return { store, persistence, async add(organizationId, uuid, weight) {
        const tree = await store.get(organizationId, uuid, { uuid, seeds: { object: {} } })
        tree.weight = weight
        return tree
    } }
}

test('LFU selects live eligible Trees globally with UUID tie-breaking and no status snapshots', async () => {
    const { store, persistence, add } = fixture()
    let heldTree
    try {
        await add('one', 'c', 2)
        await add('one', 'b', 2)
        await add('one', 'a', 2)
        await add('two', 'd', 1)
        const active = heldTree = await add('two', 'active', 0)
        active.active++
        await add('one', 'queued', 0)
        store.status = () => { throw Error('Selection must not allocate diagnostic snapshots') }
        assert.deepEqual(await store.harvest({ limit: 1 }), { count: 1 })
        assert.equal(store.organizations.get('one').trees.has('queued'), false)
        assert.deepEqual(await store.harvest({ limit: 1 }), { count: 1 })
        assert.equal(store.organizations.get('two').trees.has('d'), false)
        assert.deepEqual(await store.harvest({ limit: 1 }), { count: 1 })
        assert.equal(store.organizations.get('one').trees.has('a'), false)
        assert.deepEqual(await store.harvest({ limit: 1 }), { count: 1 })
        assert.equal(store.organizations.get('one').trees.has('b'), false)
        assert.equal(store.organizations.get('one').trees.has('c'), true)
        assert.equal(store.organizations.get('two').trees.has('active'), true)
    } finally { if (heldTree) heldTree.active--; await store.close() }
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
        assert.deepEqual(await store.harvest({ organizationId: 'one', uuid: 'hot' }), { count: 1 })
        assert.deepEqual(await store.harvest({ organizationId: 'one' }), { count: 0 })
        assert.equal(store.organizations.get('two').trees.has('other'), true)
        await assert.rejects(store.harvest({ limit: -1 }), /non-negative integer/)
    } finally { await store.close() }
})

test('natural harvesting removes an empty organization after active work drains and retained handles reacquire it', async () => {
    const { store } = fixture()
    const initialize = entry => store.initializeOrganization(entry, { seeds: { object: {} } })
    let release
    try {
        const entry = await store.getOrganization('natural', initialize)
        const handle = entry.organization.db
        await store.get('natural', 'only', { uuid: 'only', seeds: { object: {} } })

        entry.ready = undefined
        let started
        const entered = new Promise(resolve => { started = resolve })
        const blocked = new Promise(resolve => { release = resolve })
        const active = store.getOrganization('natural', async () => {
            started()
            await blocked
            return entry.organization
        })
        await entered
        assert.deepEqual(await store.harvest({ organizationId: 'natural' }), { count: 1 })
        assert.equal(store.organizations.get('natural'), entry, 'active organization work defers natural removal')
        assert.equal(entry.trees.size, 0)

        release()
        await active
        assert.equal(store.organizations.has('natural'), false, 'activity completion removes the empty entry')

        entry.initialize = initialize
        const result = await handle.execute({ execute: 'object.create', object: { uuid: 'retained-handle', value: 1 } })
        assert.equal(result.success, true, result.error?.join('; '))
        assert.notEqual(store.organizations.get('natural'), entry, 'retained handles reacquire the current entry')
        assert.ok(store.organizations.get('natural').trees.size > 0)
    } finally { release?.(); await store.close() }
})

test('subsequent Tree creation cancels pending natural organization removal', async () => {
    const { store } = fixture()
    const initialize = entry => store.initializeOrganization(entry, { seeds: { object: {} } })
    let release
    try {
        const entry = await store.getOrganization('recreated-during-harvest', initialize)
        await store.get(entry.uuid, 'first', { uuid: 'first', seeds: { object: {} } })
        entry.ready = undefined
        let started
        const entered = new Promise(resolve => { started = resolve })
        const blocked = new Promise(resolve => { release = resolve })
        const active = store.getOrganization(entry.uuid, async () => {
            started()
            await blocked
            return entry.organization
        })
        await entered
        assert.deepEqual(await store.harvest({ organizationId: entry.uuid }), { count: 1 })
        assert.equal(store.organizations.get(entry.uuid), entry)

        const nextTree = await store.get(entry.uuid, 'next', { uuid: 'next', seeds: { object: {} } })
        release()
        await active
        assert.equal(store.organizations.get(entry.uuid), entry)
        assert.equal(entry.trees.get(nextTree.uuid), nextTree)
    } finally { release?.(); await store.close() }
})

test('stale natural removal cannot delete a replacement organization entry', async () => {
    const { store } = fixture()
    const initialize = entry => store.initializeOrganization(entry, { seeds: { object: {} } })
    let release
    try {
        const entry = await store.getOrganization('replacement', initialize)
        await store.get(entry.uuid, 'only', { uuid: 'only', seeds: { object: {} } })
        entry.ready = undefined
        let started
        const entered = new Promise(resolve => { started = resolve })
        const blocked = new Promise(resolve => { release = resolve })
        const active = store.getOrganization(entry.uuid, async () => {
            started()
            await blocked
            return entry.organization
        })
        await entered
        assert.deepEqual(await store.harvest({ organizationId: entry.uuid }), { count: 1 })

        store.organizations.delete(entry.uuid)
        const replacement = await store.getOrganization(entry.uuid, initialize)
        assert.notEqual(replacement, entry)
        release()
        await active
        assert.equal(store.organizations.get(entry.uuid), replacement)
    } finally { release?.(); await store.close() }
})

test('unlimited harvesting scans each Tree once and never traverses its leaves', async () => {
    const { store, add } = fixture()
    let checks = 0
    try {
        await store.getOrganization('one', async entry => ({ uuid: entry.uuid }))
        const entry = store.organizations.get('one')
        for (let i = 0; i < 100; i++) {
            const tree = await add('one', `tree-${i}`, i)
            Object.defineProperty(treeContexts.get(tree), 'canDrop', { get() { checks++; return true } })
            Object.defineProperty(tree, 'leaves', { get() { throw Error('Harvesting must only drop the Tree reference') } })
        }
        assert.deepEqual(await store.harvest(), { count: 100 })
        assert.equal(checks, 100)
        assert.equal(entry.trees.size, 0, 'every Tree reference is removed')
        assert.equal(store.organizations.has('one'), false, 'the final Tree drop removes its empty organization')
    } finally { await store.close() }
})
