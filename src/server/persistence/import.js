// Import resources individually using the source's native list and read operations.
export async function importResources(request, { list, read, execute }) {
    const { organizationId, seed } = request
    const organizations = organizationId === undefined ? await list({ operation: 'list', kind: 'organization' }) :
        Array.isArray(organizationId) ? organizationId : [organizationId]
    let count = 0
    async function transfer(resource) {
        const data = await read({ ...resource, operation: 'read' })
        if (data === undefined || data === null) return
        const result = await execute({ ...resource, operation: 'write', data, localOnly: true })
        if (result?.accepted === false || result?.success === false)
            throw new Error('Import write failed: ' + resource.uuid)
        count++
    }
    for await (const organizationId of organizations) {
        if (typeof organizationId !== 'string' || !organizationId)
            throw new TypeError('Import requires organizationId')
        await transfer({ organizationId, kind: 'seeds', seed: organizationId, uuid: organizationId })
        const seedUuids = seed === undefined ? await list({ organizationId, kind: 'seed', operation: 'list' }) :
            Array.isArray(seed) ? seed : [seed]
        for await (const seedUuid of seedUuids) {
            await transfer({ organizationId, seed: seedUuid, kind: 'seed', uuid: seedUuid })
            for (const kind of ['branch', 'root', 'leaf']) {
                for await (const uuid of await list({ organizationId, seed: seedUuid, kind, operation: 'list' }))
                    await transfer({ organizationId, seed: seedUuid, kind, uuid })
            }
        }
    }
    return { count }
}
