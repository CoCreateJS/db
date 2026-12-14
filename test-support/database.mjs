import { after } from 'node:test'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { init as initPersistence } from '../src/server/persistence/index.js'
import { createRuntime as sourceDB } from './runtime.mjs'

let sequence = 0
const directories = new Set()
const instances = new Set()

function testDirectory() {
    const directory = join(tmpdir(), `cocreatedb-test-${process.pid}-${sequence++}`)
    directories.add(directory)
    return directory
}

export async function createTestDatabase(server = {}, options = {}) {
    const configured = { ...options }
    if (configured.persistence === undefined && server.persistence === undefined) {
        const directory = configured.directory ?? testDirectory()
        directories.add(directory)
        configured.persistence = await initPersistence({ directory })
    }
    delete configured.directory
    const db = await sourceDB(server, configured)
    instances.add(db)
    return db
}

export async function flushCreatedDatabases() {
    await Promise.all([...instances].map(async db => { await db.persistence?.close(); await db.trees.close() }))
}


after(async () => {
    await flushCreatedDatabases()
    await Promise.all([...directories].map(directory => rm(directory, { recursive: true, force: true })))
})

export default createTestDatabase
