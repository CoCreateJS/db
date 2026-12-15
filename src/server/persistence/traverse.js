// Enumerate physical persistence resources without reading or writing their contents.
export async function* traverse(request, list) {
    const { organizationId, root } = request
    const organizations = Array.isArray(organizationId) ? organizationId : [organizationId]
    for (const organizationId of organizations) {
        if (typeof organizationId !== 'string' || !organizationId)
            throw new TypeError('Persistence transfer requires organizationId')
        yield { organizationId, kind: 'roots', root: organizationId, uuid: organizationId }
        const roots = root === undefined ? await list({ organizationId, kind: 'root' }) :
            Array.isArray(root) ? root : [root]
        for await (const root of roots) {
            yield { organizationId, root, kind: 'root', uuid: root }
            for (const kind of ['branch', 'leaf']) {
                for await (const uuid of await list({ organizationId, root, kind }))
                    yield { organizationId, root, kind, uuid }
            }
        }
    }
}
