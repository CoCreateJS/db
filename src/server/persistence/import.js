import { traverse } from './traverse.js'

// Import resources individually using the source's native list and read operations.
export async function importResources(request, { list, read, execute }) {
    let count = 0
    for await (const resource of traverse(request, resource => list({ ...resource, operation: 'list' }))) {
        const data = await read({ ...resource, operation: 'read' })
        if (data === undefined || data === null) continue
        const result = await execute({ ...resource, operation: 'write', data, localOnly: true })
        if (result?.accepted === false || result?.success === false)
            throw new Error('Import write failed: ' + resource.uuid)
        count++
    }
    return { count }
}
