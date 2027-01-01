import { isDeepStrictEqual } from 'node:util'
import { exportResources } from './export.js'
import { listResources } from './transfer.js'

function timestamp(resource) {
    const object = resource.object ?? resource
    for (const value of [object.updated?.on, object.created?.on]) {
        const time = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN
        if (Number.isFinite(time)) return time
    }
}

function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Merge object fields recursively; arrays and scalar values are replaced.
function merge(older, newer) {
    if (!isObject(older) || !isObject(newer)) return newer
    const result = { ...older }
    for (const key of Object.keys(newer)) {
        Object.defineProperty(result, key, {
            value: Object.hasOwn(older, key) ? merge(older[key], newer[key]) : newer[key],
            enumerable: true, writable: true, configurable: true
        })
    }
    return result
}

// Reconcile serialized resources without performing any persistence operations.
export function reconcile(local, external, resource) {
    const left = local == null ? undefined : JSON.parse(local)
    const right = external == null ? undefined : JSON.parse(external)
    const localTime = left === undefined ? undefined : timestamp(left)
    const externalTime = right === undefined ? undefined : timestamp(right)
    if ((left !== undefined && localTime === undefined) || (right !== undefined && externalTime === undefined))
        console.error('Sync resource missing valid updated.on or created.on', {
            organizationId: resource.organizationId,
            uuid: resource.uuid,
            kind: resource.kind,
            local: left !== undefined && localTime === undefined,
            external: right !== undefined && externalTime === undefined
        })

    if (left === undefined) return right === undefined ? {} : { local: external }
    if (right === undefined) return { external: local }
    if (isDeepStrictEqual(left, right)) return {}

    const localWins = (localTime ?? -Infinity) >= (externalTime ?? -Infinity)
    // Structural resources must retain their complete serialized representation.
    if (resource.kind !== 'leaf') return localWins ? { external: local } : { local: external }

    const merged = localWins ? merge(right, left) : merge(left, right)
    const data = JSON.stringify(merged)
    return {
        ...(!isDeepStrictEqual(left, merged) ? { local: data } : {}),
        ...(!isDeepStrictEqual(right, merged) ? { external: data } : {})
    }
}

// Reuse export traversal over the union of materialized resource identifiers.
export async function syncResources(request, { list, listExternal, execute, read, write, writeLocal }) {
    return exportResources(request, {
        includeBinary: false,
        async *list(resource) {
            const seen = new Set()
            for await (const uuid of listResources(list, resource)) {
                if (seen.has(uuid)) continue
                seen.add(uuid)
                yield uuid
            }
            for await (const uuid of listResources(listExternal, resource)) {
                if (seen.has(uuid)) continue
                seen.add(uuid)
                yield uuid
            }
        },
        async execute(resource) {
            const local = await execute(resource)
            const external = await read({ ...resource, localOnly: true })
            if (local == null && external == null) return undefined
            return { local, external }
        },
        async read(resource) {
            const local = await execute(resource)
            return local ?? await read({ ...resource, localOnly: true })
        },
        async write({ operation, data, ...resource }) {
            const changes = reconcile(data.local, data.external, resource)
            if (changes.local !== undefined) {
                const result = await writeLocal({ ...resource, operation: 'write', data: changes.local })
                if (result?.accepted === false || result?.success === false)
                    throw new Error('Sync local write failed: ' + resource.uuid)
            }
            if (changes.external !== undefined) {
                const result = await write({ ...resource, operation: 'write', data: changes.external })
                if (result?.accepted === false || result?.success === false)
                    throw new Error('Sync external write failed: ' + resource.uuid)
            }
        }
    })
}
