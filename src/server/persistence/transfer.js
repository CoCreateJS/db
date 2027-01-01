const pageSize = 128
const concurrency = 4
import { persistencePath } from './disk.js'
import { binaryReferences } from '../trees/binary.js'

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

export async function visitResources(request, list, visit, read, { includeBinary = true } = {}) {
    if (typeof read !== 'function') throw new TypeError('Persistence transfer requires resource reads')
    const decode = value => typeof value === 'string' ? JSON.parse(value) : value
    const organizations = request.organizationId === undefined
        ? listResources(list, { kind: 'organization' })
        : [request.organizationId]
    for await (const organizationId of organizations) {
        if (typeof organizationId !== 'string' || !organizationId)
            throw new TypeError('Persistence transfer requires organizationId')
        const organization = { organizationId, kind: 'sprouts', seed: organizationId, uuid: organizationId }
        await visit(organization)
        {
            const stored = decode(await read({ ...organization, operation: 'read', structured: true }))
            const definitions = stored?.seeds
            if (!definitions || typeof definitions !== 'object') continue
            const descendants = name => Object.entries(definitions).filter(([, seed]) => seed.parent === name).map(([child]) => child)
            const trees = new Map()
            const visitSeed = async (name, logicalSeeds = {}, parents = []) => {
                const path = [...parents, name]
                const dimensions = ['storage', 'database', 'array']
                const seeds = Object.fromEntries(dimensions.slice(0, Math.min(path.length, dimensions.length)).map((dimension, index) =>
                    [dimension, logicalSeeds[path[index]] ?? path[index]]))
                const uuid = persistencePath({ operation: 'read', kind: 'sprout', organizationId, seeds })
                if (request.seed !== undefined) {
                    const selected = Array.isArray(request.seed) ? request.seed : [request.seed]
                    if (!selected.includes(uuid)) return
                }
                if (request.seeds && JSON.stringify(request.seeds) !== JSON.stringify(seeds)) return
                let pending = trees.get(uuid)
                if (!pending) {
                    const sprout = { organizationId, kind: 'sprout', seed: uuid, uuid, seeds }
                    pending = (async () => {
                        await visit(sprout)
                        const config = decode(await read({ ...sprout, operation: 'read', structured: true }))
                        for (const { key } of config?.indexes ?? []) for (const kind of ['root', 'branch'])
                            await eachConcurrent(listResources(list, { ...sprout, kind, key }), uuid => visit({ ...sprout, kind, key, uuid }))
                        const leaves = []
                        await eachConcurrent(listResources(list, { ...sprout, kind: 'leaf' }), async leafUuid => {
                            const resource = { ...sprout, kind: 'leaf', uuid: leafUuid }
                            const value = decode(await read({ ...resource, operation: 'read', structured: true }))
                            const leaf = value?.object ?? value
                            if (includeBinary) for (const uuid of binaryReferences(leaf) ?? [])
                                await visit({ ...sprout, kind: 'binary', uuid })
                            await visit(resource)
                            if (leaf) leaves.push(leaf)
                        })
                        return leaves
                    })()
                    trees.set(uuid, pending)
                }
                for (const leaf of await pending) if (leaf._tree === name)
                    for (const child of descendants(name))
                        await visitSeed(child, { ...logicalSeeds, [name]: leaf.name }, path)
            }
            for (const [name, seed] of Object.entries(definitions))
                if (seed.parent === undefined) await visitSeed(name)
            continue
        }
    }
}
