import DB from '../src/server/index.js'
import { databaseRuntimes } from '../src/server/context.js'

export async function createRuntime(server, options) {
    const db = await DB.init(server, { ...options, prompt: false })
    return databaseRuntimes.get(db)
}
