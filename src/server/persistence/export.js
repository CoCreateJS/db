import { traverse } from './traverse.js'

// Export materialized resources individually, without buffering a dataset.
export async function exportResources(request, { list, execute, write }) {
    let count = 0
    for await (const resource of traverse(request, list)) {
        const data = await execute({ ...resource, operation: 'read', localOnly: true })
        if (data === undefined) continue
        await write({ ...resource, operation: 'write', data })
        count++
    }
    return { count }
}
