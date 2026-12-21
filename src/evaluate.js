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
    const node = structuredClone(object)
    const seen = new WeakMap()

    async function resolve(value) {
        if (value === null || typeof value !== 'object') return value
        const array = Array.isArray(value)
        if (!array && Object.getPrototypeOf(value) !== Object.prototype &&
            Object.getPrototypeOf(value) !== null) return value
        if (seen.has(value)) return seen.get(value)
        const keys = Object.keys(value)
        if (!array && keys.length === 1 && keys[0] === '$evaluate') {
            const result = await evaluateAsync({ executeAST: value.$evaluate, node, payload })
            seen.set(value, result)
            return result
        }
        const result = array ? new Array(value.length) : Object.create(Object.getPrototypeOf(value))
        seen.set(value, result)
        for (const key of keys)
            Object.defineProperty(result, key, {
                value: await resolve(value[key]), enumerable: true, writable: true, configurable: true
            })
        return result
    }

    return resolve(node)
}
