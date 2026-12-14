import { isDeepStrictEqual } from 'node:util'

function timestamp(resource) {
    const value = (resource.object ?? resource).updated?.on
    const time = typeof value === 'number' ? value : Date.parse(value)
    return Number.isFinite(time) ? time : undefined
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
    if (external == null) return { external: local }
    const left = JSON.parse(local)
    const right = JSON.parse(external)
    if (isDeepStrictEqual(left, right)) return {}

    const localTime = timestamp(left)
    const externalTime = timestamp(right)
    if (localTime === undefined || externalTime === undefined)
        console.error('Sync resource missing valid updated.on', {
            organizationId: resource.organizationId,
            uuid: resource.uuid,
            kind: resource.kind,
            local: localTime === undefined,
            external: externalTime === undefined
        })

    const merged = (localTime ?? -Infinity) >= (externalTime ?? -Infinity)
        ? merge(right, left) : merge(left, right)
    const data = JSON.stringify(merged)
    return {
        ...(!isDeepStrictEqual(left, merged) ? { local: data } : {}),
        ...(!isDeepStrictEqual(right, merged) ? { external: data } : {})
    }
}
