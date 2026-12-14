import test from 'node:test'
import assert from 'node:assert/strict'
import { exportResources } from '../src/server/persistence/export.js'
import { importResources } from '../src/server/persistence/import.js'

const request = { organizationId: 'org' }
async function* list({ kind }) {
    yield { root: 'r', branch: 'b', leaf: 'l' }[kind]
}
const expected = ['roots', 'root', 'branch', 'leaf']

test('export enumerates and transfers resources sequentially', async () => {
    const writes = []
    const result = await exportResources(request, {
        list,
        execute: async resource => JSON.stringify(resource.uuid),
        write: async resource => { writes.push(resource) }
    })
    assert.deepEqual(writes.map(resource => resource.kind), expected)
    assert.equal(result.count, 4)
    assert.ok(writes.every(resource => resource.operation === 'write'))
})

test('import uses the same resource identities and stops on rejected writes', async () => {
    const writes = []
    const adapters = {
        list,
        read: async resource => JSON.stringify(resource.uuid),
        execute: async resource => { writes.push(resource); return { accepted: true } }
    }
    assert.equal((await importResources(request, adapters)).count, 4)
    assert.deepEqual(writes.map(resource => resource.kind), expected)
    await assert.rejects(importResources(request, {
        ...adapters, execute: async () => ({ accepted: false })
    }), /Import write failed/)
})
