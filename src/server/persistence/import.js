// Import resources individually using the source's native list and read operations.
export async function importResources(request, { list, read, execute }) {
    const { organizationId, root } = request
    const organizations = Array.isArray(organizationId) ? organizationId : [organizationId]
    let count = 0
    async function transfer(resource) {
        const data = await read({ ...resource, operation: 'read' })
        if (data === undefined || data === null) return
        const result = await execute({ ...resource, operation: 'write', data, localOnly: true })
        if (result?.accepted === false || result?.success === false)
            throw new Error('Import write failed: ' + resource.uuid)
        count++
    }
    for (const organizationId of organizations) {
        if (typeof organizationId !== 'string' || !organizationId)
            throw new TypeError('Import requires organizationId')
        await transfer({ organizationId, kind: 'roots', root: organizationId, uuid: organizationId })
        const roots = root === undefined ? await list({ organizationId, kind: 'root', operation: 'list' }) :
            Array.isArray(root) ? root : [root]
        for await (const root of roots) {
            await transfer({ organizationId, root, kind: 'root', uuid: root })
            for (const kind of ['branch', 'rootBranch', 'leaf']) {
                for await (const uuid of await list({ organizationId, root, kind, operation: 'list' }))
                    await transfer({ organizationId, root, kind, uuid })
            }
        }
    }
    return { count }
}
