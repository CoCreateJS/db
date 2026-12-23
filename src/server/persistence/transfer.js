const pageSize = 128
const concurrency = 4

export async function* listResources(list, resource) {
    let cursor
    for (;;) {
        const response = await list({ ...resource, operation: 'list', limit: pageSize,
            ...(cursor === undefined ? {} : { cursor }) })
        if (response?.[Symbol.asyncIterator]) {
            yield* response
            return
        }
        if (response?.[Symbol.iterator] && typeof response !== 'string') {
            yield* response
            return
        }
        if (response == null) return
        if (!Array.isArray(response.items)) throw new TypeError('Persistence list must return an iterable or a page with items')
        yield* response.items
        if (response.nextCursor === undefined || response.nextCursor === null) return
        if (Object.is(response.nextCursor, cursor)) throw new Error('Persistence list cursor did not advance')
        cursor = response.nextCursor
    }
}

async function eachConcurrent(values, visit) {
    const iterator = values[Symbol.asyncIterator]?.() ?? values[Symbol.iterator]()
    let failed
    async function run() {
        while (!failed) {
            let next
            try { next = await iterator.next() }
            catch (error) { failed ??= error; return }
            if (next.done || failed) return
            try { await visit(next.value) }
            catch (error) { failed ??= error; return }
        }
    }
    await Promise.all(Array.from({ length: concurrency }, run))
    if (failed) throw failed
}

export async function visitResources(request, list, visit) {
    const organizations = request.organizationId === undefined
        ? listResources(list, { kind: 'organization' })
        : [request.organizationId]
    for await (const organizationId of organizations) {
        if (typeof organizationId !== 'string' || !organizationId)
            throw new TypeError('Persistence transfer requires organizationId')
        await visit({ organizationId, kind: 'seeds', seed: organizationId, uuid: organizationId })
        const seedScope = request.operation === 'sync' ? request.seed : undefined
        const seeds = seedScope === undefined ? listResources(list, { organizationId, kind: 'seed' }) :
            Array.isArray(seedScope) ? seedScope : [seedScope]
        for await (const seed of seeds) {
            await visit({ organizationId, seed, kind: 'seed', uuid: seed })
            for (const kind of ['root', 'branch', 'leaf'])
                await eachConcurrent(listResources(list, { organizationId, seed, kind }), uuid =>
                    visit({ organizationId, seed, kind, uuid }))
        }
    }
}
