import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import DB from '../src/server/index.js'
import { databaseRuntimes } from '../src/server/context.js'

test('server awareness cleanup serializes before same-endpoint reconnection registration', async () => {
    const organizationId = `awareness-org-${crypto.randomUUID()}`
    const server = new EventEmitter()
    Object.assign(server, { id: 'awareness-server', workerId: 3, clusterId: 'awareness-cluster' })
    const db = await DB.init(server, { prompt: false, persistence: false })
    const base = { organizationId, storage: 'system', database: 'awareness', array: 'clients' }
    const create = uuid => db.execute({
        ...base,
        execute: 'db.object.create',
        object: { uuid, resourceId: 'resource', clientId: 'client', serverId: server.id, workerId: server.workerId }
    })
    let beginDelete
    let finishDelete
    const deleting = new Promise(resolve => { beginDelete = resolve })
    const deleteGate = new Promise(resolve => { finishDelete = resolve })
    const trees = databaseRuntimes.get(db).trees
    const executeTree = trees.executeRequest.bind(trees)
    trees.executeRequest = async (entry, request) => {
        if (request.execute === 'object.delete') {
            beginDelete()
            await deleteGate
        }
        return executeTree(entry, request)
    }

    try {
        assert.equal((await create('old-registration')).success, true)
        const cleanup = db.execute({
            ...base,
            execute: 'db.object.delete',
            filter: { query: { clientId: 'client', serverId: server.id, workerId: server.workerId }, limit: 0 }
        })
        await deleting
        const reconnect = create('new-registration')
        finishDelete()
        assert.equal((await cleanup).success, true)
        assert.equal((await reconnect).success, true)
        const result = await db.execute({
            ...base,
            execute: 'db.object.read',
            object: { uuid: 'new-registration' }
        })
        assert.deepEqual(result.object.map(record => record.uuid), ['new-registration'])
    } finally {
        finishDelete()
        await db.trees.close()
    }
})
