// Export materialized resources individually, without buffering a dataset.
export async function exportResources(request, { list, execute, write }) {
    const { organizationId, seed } = request
    const organizations = organizationId === undefined ? await list({ operation: 'list', kind: 'organization' }) :
        Array.isArray(organizationId) ? organizationId : [organizationId]
    let count = 0
    async function transfer(resource) {
        const data = await execute({ ...resource, operation: 'read', localOnly: true })
        if (data === undefined) return
        await write({ ...resource, operation: 'write', data })
        count++
    }
    for await (const organizationId of organizations) {
        if (typeof organizationId !== 'string' || !organizationId)
            throw new TypeError('Export requires organizationId')
        await transfer({ organizationId, kind: 'seeds', seed: organizationId, uuid: organizationId })
        const seedUuids = seed === undefined ? list({ organizationId, kind: 'seed' }) :
            Array.isArray(seed) ? seed : [seed]
        for await (const seedUuid of seedUuids) {
            await transfer({ organizationId, seed: seedUuid, kind: 'seed', uuid: seedUuid })
            for (const kind of ['branch', 'root', 'leaf']) {
                for await (const uuid of list({ organizationId, seed: seedUuid, kind }))
                    await transfer({ organizationId, seed: seedUuid, kind, uuid })
            }
        }
    }
    return { count }
}
