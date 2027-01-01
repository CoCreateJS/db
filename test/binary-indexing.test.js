import test from 'node:test'
import assert from 'node:assert/strict'
import { indexValues } from '../src/server/trees/tree/leaves.js'
import validateIndexes from '../src/server/trees/validators.js'
import { createTestTree } from '../test-support/tree.mjs'
import { MemoryDisk } from '../test-support/memory-disk.mjs'
import { waitForIndex } from './benchmarks/shared/wait-for-index.mjs'
import { persistencePath } from '../src/server/persistence/index.js'
import { treeContexts } from '../src/server/trees/tree/context.js'

const scope = { organizationId: 'standalone', storage: 'test', database: 'app', array: 'items' }
const binary = uuid => ({ $binary: uuid })

test('indexValues omits exact persistent references while preserving sibling and malformed values', () => {
    const values = indexValues({
        name: 'example',
        binary: 'ordinary value',
        description: 'binary[0]',
        image: { src: binary('image-uuid'), width: 1920, height: 1080 },
        attachments: [{ name: 'document.pdf', src: binary('document-uuid') }],
        repeated: [binary('same-uuid'), binary('same-uuid')],
        malformed: { $binary: 'not-a-reference', label: 'ordinary shape' },
        numericMarker: { $binary: 0 }
    })

    assert.equal(values.get('name'), 'example')
    assert.equal(values.get('binary'), 'ordinary value')
    assert.equal(values.get('description'), 'binary[0]')
    assert.equal(values.get('image.width'), 1920)
    assert.equal(values.get('image.height'), 1080)
    assert.equal(values.get('attachments[0].name'), 'document.pdf')
    assert.equal(values.has('image.src'), false)
    assert.equal(values.has('image.src.$binary'), false)
    assert.equal(values.has('attachments[0].src.$binary'), false)
    assert.equal(values.has('repeated[0].$binary'), false)
    assert.equal(values.has('repeated[1].$binary'), false)
    assert.equal(values.get('malformed.$binary'), 'not-a-reference')
    assert.equal(values.get('malformed.label'), 'ordinary shape')
    assert.equal(values.get('numericMarker.$binary'), 0)
})

test('index construction, cold reconstruction, updates and removal keep binary references opaque', async () => {
    const persistence = new MemoryDisk()
    const tree = await createTestTree({ persistence, config: { branch: { length: 8 }, root: { length: 8 } } })
    const uuid = 'binary-index-leaf'
    const primary = persistencePath({ operation: 'read', kind: 'sprout', ...scope,
        seeds: { storage: scope.storage, database: scope.database, array: scope.array } })
    try {
        for (const [resource, data] of [['persistent-image-uuid', Uint8Array.from([21, 22])],
            ['persistent-file-uuid', Uint8Array.from([31, 32])]])
            await persistence.execute({ ...scope, operation: 'write', kind: 'binary', uuid: resource,
                seeds: { storage: scope.storage, database: scope.database, array: scope.array }, data })
        const bootstrap = await tree.execute({ ...scope, execute: 'object.create', object: { uuid: 'binary-index-bootstrap' } })
        assert.equal(bootstrap.success, true, bootstrap.error?.join('; '))
        const engine = tree.getTree(primary)
        await treeContexts.get(engine).createLeaf('object', {
            uuid, name: 'photo', image: { src: binary('persistent-image-uuid'), width: 1920 },
            attachments: [{ name: 'file', src: binary('persistent-file-uuid') }]
        })
        await waitForIndex(tree)
        const bootstrapDelete = await tree.execute({ ...scope, execute: 'object.delete', object: { uuid: 'binary-index-bootstrap' } })
        assert.equal(bootstrapDelete.success, true, bootstrapDelete.error?.join('; '))
        await waitForIndex(tree)

        let fields = await tree.getPrimaryBranch({ ...scope, execute: 'object.read' })
        assert.equal(fields.fields.some(field => field.key.includes('$binary')), false)
        assert.equal(fields.fields.some(field => field.key === 'image.width'), true)
        assert.equal(fields.fields.some(field => field.key === 'attachments[0].name'), true)

        assert.deepEqual(await tree.harvest({ uuid: primary }), { count: 1 })
        const coldRead = await tree.execute({ ...scope, execute: 'object.read', object: { uuid },
            filter: { key: { uuid: 1 }, limit: 0 } })
        assert.equal(coldRead.success, true, coldRead.error?.join('; '))
        assert.equal(coldRead.object.length, 1)
        const cold = await tree.getLeaf(uuid)
        const restored = await cold.getIndex()
        assert.equal(Object.keys(restored).some(key => key.includes('$binary')), false)
        assert.ok(Object.hasOwn(restored, 'image.width'))
        assert.ok(Object.hasOwn(restored, 'attachments[0].name'))

        const binaryWritesBefore = persistence.events.filter(event => event === 'binary-write').length
        const binaryReadsBefore = persistence.events.filter(event => event === 'binary-read').length
        const updated = await tree.execute({ ...scope, execute: 'object.update', awaitIndex: true,
            object: { uuid, 'image.width': 2560 } })
        assert.equal(updated.success, true, updated.error?.join('; '))
        assert.equal(updated.object[0].image.src.$binary, 0)
        assert.equal(updated.object[0].attachments[0].src.$binary, 1)
        assert.deepEqual([...updated.object[0].$binary[0]], [21, 22])
        assert.deepEqual([...updated.object[0].$binary[1]], [31, 32])
        assert.equal(persistence.events.filter(event => event === 'binary-read').length, binaryReadsBefore + 2)
        assert.equal(persistence.events.filter(event => event === 'binary-write').length, binaryWritesBefore)
        assert.equal((await tree.execute({ ...scope, execute: 'object.read', filter: {
            query: { 'image.width': 1920 }, key: { uuid: 1 }, limit: 0
        } })).object.length, 0)
        assert.equal((await tree.execute({ ...scope, execute: 'object.read', filter: {
            query: { 'image.width': 2560 }, key: { uuid: 1 }, limit: 0
        } })).object.length, 1)

        const removed = await tree.execute({ ...scope, execute: 'object.delete', object: { uuid } })
        assert.equal(removed.success, true, removed.error?.join('; '))
        await waitForIndex(tree)
        assert.equal((await tree.execute({ ...scope, execute: 'object.read', filter: {
            query: { 'image.width': 2560 }, limit: 0
        } })).object.length, 0)
        fields = await tree.getPrimaryBranch({ ...scope, execute: 'object.read' })
        assert.equal(fields.fields.some(field => field.key.includes('$binary')), false)
        assert.equal(persistence.events.filter(event => event === 'binary-read').length, binaryReadsBefore + 2,
            'projected read and index maintenance do not hydrate binary resources')
    } finally { await tree.close() }
})

test('unique validation rejects direct paths into internal binary references', async () => {
    let checked
    const errors = await validateIndexes(
        { image: { src: binary('persistent-image-uuid') } },
        { 'image.src.$binary': { unique: true } },
        { isUnique: async values => { checked = values; return { 'image.src.$binary': true } } }
    )
    assert.ok(errors.some(error => error.includes('internal binary reference paths')))
    assert.equal(checked, undefined)
})
