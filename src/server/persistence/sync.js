import { isDeepStrictEqual } from 'node:util'
import { exportResources } from './export.js'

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
    const left = JSON.parse(local)
    const right = external == null ? undefined : JSON.parse(external)
    const localTime = timestamp(left)
    const externalTime = right === undefined ? undefined : timestamp(right)
    if (resource.kind === 'leaf' && (localTime === undefined || (right !== undefined && externalTime === undefined)))
        console.error('Sync resource missing valid updated.on or created.on', {
            organizationId: resource.organizationId,
            uuid: resource.uuid,
            kind: resource.kind,
            local: localTime === undefined,
            external: right !== undefined && externalTime === undefined
        })

    if (right === undefined) return { external: local }
    if (isDeepStrictEqual(left, right)) return {}

    // Native index/configuration resources are not independent document fields.
    // Preserve the local structural resource as a whole.
    if (resource.kind !== 'leaf') return { external: local }

    const merged = (localTime ?? -Infinity) >= (externalTime ?? -Infinity)
        ? merge(right, left) : merge(left, right)
    const data = JSON.stringify(merged)
    return {
        ...(!isDeepStrictEqual(left, merged) ? { local: data } : {}),
        ...(!isDeepStrictEqual(right, merged) ? { external: data } : {})
    }
}

// Reuse local export traversal; reconcile each resource with its destination.
export async function syncResources(request, { list, execute, read, write, writeLocal }) {
    return exportResources(request, {
        list,
        execute,
        async write({ operation, data, ...resource }) {
            const external = await read({ ...resource, operation: 'read' })
            const changes = reconcile(data, external, resource)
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
