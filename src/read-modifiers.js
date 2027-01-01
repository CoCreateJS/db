import { isEqualArray, isSupportedTypedArray } from '@cocreate/utils'

const path = key => key.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean).join('.')
const omittedQueryField = Symbol('omittedQueryField')

function containsSlice(value, seen = new WeakSet()) {
    if (!value || typeof value !== 'object' || seen.has(value)) return false
    seen.add(value)
    if (Object.hasOwn(value, '$slice')) return true
    return Object.values(value).some(child => containsSlice(child, seen))
}

export function containsReadBytes(value, seen = new WeakSet()) {
    if (!value || typeof value !== 'object' || seen.has(value)) return false
    seen.add(value)
    if (Object.hasOwn(value, '$bytes')) return true
    return Object.values(value).some(child => containsReadBytes(child, seen))
}

const canonicalModifierPath = field => typeof field === 'string' &&
    /^[^.[\]]+(?:\[(?:0|[1-9]\d*)\])*(?:\.[^.[\]]+(?:\[(?:0|[1-9]\d*)\])*)*$/.test(field)

function normalizeBytesArguments(args, field) {
    if (!args || typeof args !== 'object' || Array.isArray(args) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(args)))
        throw new TypeError('$bytes query arguments must be an object')
    const supported = new Set(['position', 'length', 'type', 'encoding'])
    for (const key of Object.keys(args)) if (!supported.has(key))
        throw new TypeError(`Unsupported $bytes argument for field: ${field}: ${key}`)

    const position = Object.hasOwn(args, 'position') ? args.position : 0
    if (!Number.isSafeInteger(position) || position < 0)
        throw new TypeError(`Invalid $bytes position for field: ${field}`)

    const lengthProvided = Object.hasOwn(args, 'length')
    const length = lengthProvided ? args.length : undefined
    if (lengthProvided && (!Number.isSafeInteger(length) || length < 0))
        throw new TypeError(`Invalid $bytes length for field: ${field}`)

    const type = Object.hasOwn(args, 'type') ? args.type : 'Uint8Array'
    if (type !== 'ArrayBuffer' && type !== 'string' && !isSupportedTypedArray(type))
        throw new TypeError(`Unsupported $bytes output type for field: ${field}`)

    const encodingProvided = Object.hasOwn(args, 'encoding')
    if (type !== 'string' && encodingProvided)
        throw new TypeError(`$bytes encoding requires string output for field: ${field}`)
    const encoding = type === 'string'
        ? (encodingProvided ? args.encoding : 'utf8') : undefined
    if (type === 'string' && !['utf8', 'binary', 'base64', 'hex'].includes(encoding))
        throw new TypeError(`Unsupported $bytes string encoding for field: ${field}`)

    return {
        position,
        ...(lengthProvided ? { length } : {}),
        type,
        ...(type === 'string' ? { encoding } : {})
    }
}

/** Remove read-side modifiers before the Boolean query reaches planning. */
export function normalizeReadSliceQuery(query) {
    const slices = new Map()
    const bytes = new Map()
    const overlaps = (left, right) => left === right || left.startsWith(right + '.') || right.startsWith(left + '.')

    const addSlice = (field, args) => {
        if (!Array.isArray(args)) throw new TypeError('$slice query arguments must be an array')
        const key = path(field)
        if (!key) throw new TypeError('$slice query requires a field path')
        for (const [existing, previous] of slices) {
            if (existing === key) {
                if (!isEqualArray(previous, args)) throw new TypeError(`Conflicting $slice modifiers for field: ${key}`)
                return
            }
            if (existing.startsWith(key + '.') || key.startsWith(existing + '.'))
                throw new TypeError(`Overlapping $slice paths: ${existing} and ${key}`)
        }
        for (const existing of bytes.keys()) if (overlaps(existing, key))
            throw new TypeError(`Ambiguous $slice and $bytes modifiers: ${existing} and ${key}`)
        slices.set(key, args)
    }

    const addBytes = (field, args) => {
        if (!canonicalModifierPath(field)) throw new TypeError('$bytes query requires a valid field path')
        const key = path(field)
        if (!key || key.split('.').some(part => ['__proto__', 'constructor', 'prototype'].includes(part)))
            throw new TypeError('$bytes query requires a valid field path')
        const descriptor = normalizeBytesArguments(args, key)
        for (const [existing, previous] of bytes) {
            if (existing === key) {
                if (previous.position !== descriptor.position ||
                    Object.hasOwn(previous, 'length') !== Object.hasOwn(descriptor, 'length') ||
                    previous.length !== descriptor.length || previous.type !== descriptor.type ||
                    previous.encoding !== descriptor.encoding)
                    throw new TypeError(`Conflicting $bytes modifiers for field: ${key}`)
                return
            }
            if (overlaps(existing, key)) throw new TypeError(`Overlapping $bytes paths: ${existing} and ${key}`)
        }
        for (const existing of slices.keys()) if (overlaps(existing, key))
            throw new TypeError(`Ambiguous $slice and $bytes modifiers: ${existing} and ${key}`)
        bytes.set(key, descriptor)
    }

    const fieldCondition = (condition, field) => {
        if (condition === null || typeof condition !== 'object' || Array.isArray(condition) ||
            condition instanceof Date || condition instanceof RegExp)
            return { value: condition, removed: false }
        const keys = Object.keys(condition)
        if (!keys.length) return { value: condition, removed: false }
        const result = {}
        let removed = false
        for (const key of keys) {
            const value = condition[key]
            if (key === '$slice') {
                addSlice(field, value)
                removed = true
            } else if (key === '$bytes') {
                addBytes(field, value)
                removed = true
            } else if (!key.startsWith('$')) {
                const nested = fieldCondition(value, field ? `${field}.${key}` : key)
                removed ||= nested.removed
                if (nested.value !== omittedQueryField) result[key] = nested.value
            } else {
                if (containsReadBytes(value)) throw new TypeError(`$bytes is not supported inside query operator: ${key}`)
                result[key] = value
            }
        }
        return { value: removed && !Object.keys(result).length ? omittedQueryField : result, removed }
    }

    const normalize = value => {
        if (Array.isArray(value)) return value.map(part => normalize(part))
        if (value === null || typeof value !== 'object' || value instanceof Date || value instanceof RegExp)
            return value
        const result = {}
        for (const [key, condition] of Object.entries(value)) {
            if (key === '$and') result[key] = Array.isArray(condition) ? condition.map(normalize) : condition
            else if (key === '$or' || key === '$nor') {
                if (containsSlice(condition)) throw new TypeError('$slice is not supported inside $or or $nor')
                if (containsReadBytes(condition)) throw new TypeError('$bytes is not supported inside $or or $nor')
                result[key] = condition
            } else if (key === '$bytes') {
                throw new TypeError('$bytes modifier requires a field path')
            } else if (!key.startsWith('$')) {
                const normalized = fieldCondition(condition, key)
                if (normalized.value !== omittedQueryField) result[key] = normalized.value
            } else {
                if (containsReadBytes(condition)) throw new TypeError(`$bytes is not supported inside query operator: ${key}`)
                result[key] = condition
            }
        }
        return result
    }

    const normalized = normalize(query)
    return { query: slices.size || bytes.size ? normalized : query, slices, bytes }
}
