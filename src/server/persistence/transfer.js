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
    let failure
    async function run() {
        while (!failure) {
            let next
            try { next = await iterator.next() }
            catch (error) { failure ??= { reason: error }; return }
            if (next.done || failure) return
            try { await visit(next.value) }
            catch (error) { failure ??= { reason: error }; return }
        }
    }
    await Promise.all(Array.from({ length: concurrency }, run))
    if (failure) throw failure.reason
}

export async function visitResources(request, list, visit) {
    const organizations = request.organizationId === undefined
        ? listResources(list, { kind: 'organization' })
        : [request.organizationId]
    for await (const organizationId of organizations) {
        if (typeof organizationId !== 'string' || !organizationId)
            throw new TypeError('Persistence transfer requires organizationId')
        await visit({ organizationId, kind: 'sprouts', seed: organizationId, uuid: organizationId })
        const seeds = request.seed === undefined ? listResources(list, { organizationId, kind: 'sprout' }) :
            Array.isArray(request.seed) ? request.seed : [request.seed]
        for await (const seed of seeds) {
            await visit({ organizationId, seed, kind: 'sprout', uuid: seed })
            for (const kind of ['root', 'branch', 'leaf'])
                await eachConcurrent(listResources(list, { organizationId, seed, kind }), uuid =>
                    visit({ organizationId, seed, kind, uuid }))
        }
    }
}
