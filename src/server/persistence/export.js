import { visitResources } from './transfer.js'

// Export materialized resources individually, without buffering a dataset.
export async function exportResources(request, { list, execute, read = execute, write, includeBinary = true }) {
    let count = 0
    await visitResources(request, list, async resource => {
        const data = await execute({ ...resource, operation: 'read', localOnly: true,
            ...(resource.kind === 'binary' ? { bytes: true } : {}) })
        if (data === undefined || data === null) {
            if (resource.kind === 'binary') throw new Error(`Export binary resource missing: ${resource.uuid}`)
            return
        }
        await write({ ...resource, operation: 'write', data })
        count++
    }, resource => read({ ...resource, operation: 'read', localOnly: true, structured: true }), { includeBinary })
    return { count }
}
