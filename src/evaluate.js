import { evaluateAsync } from '@cocreate/evaluate'

/** Resolve explicit stored expressions without changing the stored document. */
export async function resolveValues(object, payload) {
    const visited = new WeakSet()
    function contains(value) {
        if (value === null || typeof value !== 'object' || visited.has(value)) return false
        if (value !== object && !Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype &&
            Object.getPrototypeOf(value) !== null) return false
        visited.add(value)
        const keys = Object.keys(value)
        for (const key of keys) {
            const descriptor = Object.getOwnPropertyDescriptor(value, key)
            if (!descriptor || !Object.hasOwn(descriptor, 'value')) continue
            if (!Array.isArray(value) && keys.length === 1 && key === '$evaluate') return true
            if (contains(descriptor.value)) return true
        }
        return false
    }
    if (!contains(object)) return object
    const snapshots = new WeakMap()
    function snapshot(value) {
        if (value === null || typeof value !== 'object') return value
        if (snapshots.has(value)) return snapshots.get(value)
        const array = Array.isArray(value)
        const prototype = Object.getPrototypeOf(value)
        if (value !== object && !array && prototype !== Object.prototype && prototype !== null) {
            const result = structuredClone(value)
            snapshots.set(value, result)
            return result
        }
        const result = array ? new Array(value.length) : Object.create(prototype === null ? null : Object.prototype)
        snapshots.set(value, result)
        for (const key of Object.keys(value)) {
            const descriptor = Object.getOwnPropertyDescriptor(value, key)
            if (Object.hasOwn(descriptor, 'value')) descriptor.value = snapshot(descriptor.value)
            Object.defineProperty(result, key, descriptor)
        }
        return result
    }
    const node = snapshot(object)
    const seen = new WeakMap()

    async function resolve(value) {
        if (value === null || typeof value !== 'object') return value
        const array = Array.isArray(value)
        if (!array && Object.getPrototypeOf(value) !== Object.prototype &&
            Object.getPrototypeOf(value) !== null) return value
        if (seen.has(value)) return seen.get(value)
        const keys = Object.keys(value)
        const expression = !array && keys.length === 1 && keys[0] === '$evaluate'
            ? Object.getOwnPropertyDescriptor(value, '$evaluate') : undefined
        if (expression && Object.hasOwn(expression, 'value')) {
            const result = await evaluateAsync({ executeAST: expression.value, node, payload })
            seen.set(value, result)
            return result
        }
        const result = array ? new Array(value.length) : Object.create(Object.getPrototypeOf(value))
        seen.set(value, result)
        for (const key of keys) {
            const descriptor = Object.getOwnPropertyDescriptor(value, key)
            if (Object.hasOwn(descriptor, 'value')) descriptor.value = await resolve(descriptor.value)
            Object.defineProperty(result, key, descriptor)
        }
        return result
    }

    return resolve(node)
}
