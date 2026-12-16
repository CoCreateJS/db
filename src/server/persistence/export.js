// Export materialized resources individually, without buffering a dataset.
export async function exportResources(request, { list, execute, write }) {
    const { organizationId, root } = request
    const organizations = Array.isArray(organizationId) ? organizationId : [organizationId]
    let count = 0
    async function transfer(resource) {
        const data = await execute({ ...resource, operation: 'read', localOnly: true })
        if (data === undefined) return
        await write({ ...resource, operation: 'write', data })
        count++
    }
    for (const organizationId of organizations) {
        if (typeof organizationId !== 'string' || !organizationId)
            throw new TypeError('Export requires organizationId')
        await transfer({ organizationId, kind: 'roots', root: organizationId, uuid: organizationId })
        const roots = root === undefined ? list({ organizationId, kind: 'root' }) :
            Array.isArray(root) ? root : [root]
        for await (const root of roots) {
            await transfer({ organizationId, root, kind: 'root', uuid: root })
            for (const kind of ['branch', 'rootBranch', 'leaf']) {
                for await (const uuid of list({ organizationId, root, kind }))
                    await transfer({ organizationId, root, kind, uuid })
            }
        }
    }
    return { count }
}
