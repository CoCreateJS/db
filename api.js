import DB, { Tree } from '@cocreate/db'

export async function example(server = {}, options = {}) {
    const db = await DB.init(server, options)
    const payload = {
        organizationId: 'example', storage: 'main', database: 'app', array: 'contacts',
        execute: 'object.create', object: { name: 'Example' }
    }
    const response = await db.execute(payload)

    // A standalone Tree composes a separate engine and storage resource.
    const tree = new Tree()
    tree.organizationId = 'temporary'
    tree.persistence = db.persistence
    await tree.init({ uuid: 'temporary-primary', parent: 'temporary-primary', roots: { object: {} }, size: 64, leafSize: 64 })
    const created = await tree.execute({ execute: 'object.create', object: { name: 'Temporary' } })
    await tree.leaves.get(created.object[0].uuid)
    await tree.leaves.has(created.object[0].uuid)
    // tree.execute = customExecute
    // tree.planner = customPlanner // (branch, query, filter)
    tree.setDiskFirst(false)
    await tree.persist()
    await tree.close()
    return { db, response, tree }
}
