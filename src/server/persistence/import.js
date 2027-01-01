import { visitResources } from './transfer.js'

// Import resources individually using the source's native list and read operations.
export async function importResources(request, { list, read, execute, includeBinary = true }) {
    let count = 0
    await visitResources(request, list, async resource => {
        const data = await read({ ...resource, operation: 'read', ...(resource.kind === 'binary' ? { bytes: true } : {}) })
        if (data === undefined || data === null) {
            if (resource.kind === 'binary') throw new Error(`Import binary resource missing: ${resource.uuid}`)
            return
        }
        const result = await execute({ ...resource, operation: 'write', data, localOnly: true })
        if (result?.accepted === false || result?.success === false)
            throw new Error('Import write failed: ' + resource.uuid)
        count++
    }, resource => read({ ...resource, operation: 'read', structured: true }), { includeBinary })
    return { count }
}
