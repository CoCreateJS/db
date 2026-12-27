import { visitResources } from './transfer.js'

// Export materialized resources individually, without buffering a dataset.
export async function exportResources(request, { list, execute, read = execute, write }) {
    let count = 0
    await visitResources(request, list, async resource => {
        const data = await execute({ ...resource, operation: 'read', localOnly: true })
        if (data === undefined) return
        await write({ ...resource, operation: 'write', data })
        count++
    }, resource => read({ ...resource, operation: 'read', localOnly: true, structured: true }))
    return { count }
}
