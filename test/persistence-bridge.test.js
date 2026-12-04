import test from 'node:test'
import assert from 'node:assert/strict'
import { emptyPersistence, executePersistence, persistenceRequest, submitPersistence } from '../src/server/persistence/index.js'

test('persistence requests preserve the optional organization field and identity precedence', () => {
    const read = { operation: 'read', kind: 'leaf' }
    assert.deepEqual(persistenceRequest({}, read), {
        ...read, path: undefined, uuid: undefined, primary: 'roots', data: undefined
    })
    const context = { path: '/configured', organizationId: 'org', uuid: 'tree' }
    assert.deepEqual(persistenceRequest(context, read), {
        ...read, path: '/configured', uuid: 'tree', primary: 'tree', data: undefined, organizationId: 'org'
    })
    assert.deepEqual(persistenceRequest(context, { ...read, uuid: 'leaf', primary: 'other' }, '/override'), {
        ...read, path: '/override', uuid: 'leaf', primary: 'other', data: undefined, organizationId: 'org'
    })
})

test('storage-disabled handoff skips request construction and an explicit adapter still receives it', () => {
    let pathReads = 0
    const context = {
        uuid: 'tree',
        persistence: emptyPersistence,
        get path() { pathReads++; return '/configured' }
    }
    const operation = { operation: 'write', kind: 'leaf', uuid: 'leaf', data: '{}' }
    submitPersistence(context, operation)
    assert.equal(pathReads, 0)

    const writes = []
    submitPersistence(context, operation, { execute(request) { writes.push(request) } })
    assert.equal(pathReads, 1)
    assert.deepEqual(writes, [{ ...operation, path: '/configured', primary: 'tree', organizationId: 'tree' }])
})

test('persistence reads distinguish missing files from adapter failures', async () => {
    for (const code of [{ code: 'ENOENT' }, { code: 'NotFound' }, { name: 'NotFoundError' }]) {
        const missing = Object.assign(new Error('missing'), code)
        const adapter = { execute() { throw missing } }
        assert.equal(await executePersistence({}, { operation: 'read', kind: 'leaf' }, adapter), undefined)
        assert.equal(await executePersistence({}, { operation: 'has', kind: 'leaf' }, adapter), false)
    }
    const failure = new Error('adapter unavailable')
    await assert.rejects(executePersistence({}, { operation: 'read', kind: 'leaf' }, {
        async execute() { throw failure }
    }), failure)
})
