import { uuid } from '@cocreate/utils'

const uuidValue = () => uuid().replaceAll('-', '')
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const normalizedBinaryObjects = new WeakMap()
const currentBinaryNormalization = new WeakMap()
const binaryValidationContexts = new WeakMap()

export function isBinaryMarker(value, keys = isRecord(value) ? Object.keys(value) : []) {
    if (!isRecord(value) || keys.length !== 1 || keys[0] !== '$binary') return false
    const descriptor = Object.getOwnPropertyDescriptor(value, '$binary')
    return Boolean(descriptor && Object.hasOwn(descriptor, 'value'))
}

export function isBinaryReference(value, keys = isRecord(value) ? Object.keys(value) : []) {
    if (!isBinaryMarker(value, keys)) return false
    const reference = Object.getOwnPropertyDescriptor(value, '$binary')
    return typeof reference.value === 'string' && reference.value.length > 0
}

export function createBinaryValidationContext(normalized) {
    const record = normalizedBinaryObjects.get(normalized)
    if (!record || !record.active || currentBinaryNormalization.get(record.object) !== record || record.used)
        throw new TypeError('binary validation requires a fresh normalization result')
    record.used = true
    record.seen = record.references.size ? new Set() : undefined
    const context = Object.freeze({ object: record.object })
    binaryValidationContexts.set(context, { record, started: false, completed: false })
    return context
}

export function beginBinaryValidation(context, object) {
    const state = binaryValidationContexts.get(context)
    if (!state) throw new TypeError('binary validation context is not internal')
    const { record } = state
    if (state.started || !record.active || currentBinaryNormalization.get(record.object) !== record || object !== record.object)
        throw new TypeError('binary validation context is not reusable')
    state.started = true
}

export function validateBinaryReference(context, id) {
    const state = binaryValidationContexts.get(context)
    if (!state?.started || state.completed || !state.record.active)
        throw new TypeError('binary validation context is not active')
    if (!state.record.references.has(id)) throw new TypeError('unauthorized persistent binary reference')
    state.record.seen.add(id)
}

export function completeBinaryValidation(context) {
    const state = binaryValidationContexts.get(context)
    if (!state?.started || state.completed || !state.record.active)
        throw new TypeError('binary validation context is not active')
    if ((state.record.seen?.size ?? 0) !== state.record.references.size)
        throw new TypeError('normalized binary reference is missing')
    state.completed = true
}

export function isBinaryPath(path) {
    return typeof path === 'string' && path.replace(/\[(\d+)\]/g, '.$1').split('.').includes('$binary')
}

export function containsBinaryReference(value, visited = new WeakSet()) {
    if (value === null || typeof value !== 'object' || visited.has(value)) return false
    if (isBinaryReference(value)) return true
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return false
    visited.add(value)
    for (const key of Object.keys(value)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key)
        if (!descriptor || !Object.hasOwn(descriptor, 'value') || containsBinaryReference(descriptor.value, visited)) return true
    }
    return false
}

/** Normalize CoSON object-local binary references without copying their bytes.
 * The input object is mutated only after its complete representation validates.
 */
export function normalizeObjectBinaries(object) {
    if (!isRecord(object)) throw new TypeError('object must be an object')
    const previous = currentBinaryNormalization.get(object)
    if (previous) previous.active = false

    const collection = Object.getOwnPropertyDescriptor(object, '$binary')
    if (!collection) {
        const normalized = { object, binaries: [] }
        const record = { object, references: new Set(), used: false, active: true }
        normalizedBinaryObjects.set(normalized, record)
        currentBinaryNormalization.set(object, record)
        return normalized
    }
    if (!Object.hasOwn(collection, 'value') || !Array.isArray(collection.value))
        throw new TypeError('object $binary must be an array')

    const entries = collection.value
    if (!collection.configurable) throw new TypeError('object $binary must be configurable')
    const references = new Set()
    const markers = []
    const dataEntries = []
    const visited = new WeakSet()
    const pending = [object]

    while (pending.length) {
        const current = pending.pop()
        if (current === null || typeof current !== 'object' || visited.has(current)) continue
        visited.add(current)

        if (ArrayBuffer.isView(current) || current instanceof ArrayBuffer) continue

        for (const key of Object.keys(current)) {
            if (current === object && key === '$binary') continue
            const descriptor = Object.getOwnPropertyDescriptor(current, key)
            if (!descriptor || !Object.hasOwn(descriptor, 'value'))
                throw new TypeError('binary normalization does not support accessors')

            const value = descriptor.value
            const keys = isRecord(value) ? Object.keys(value) : []
            if (isRecord(value) && Object.hasOwn(value, '$binary') && !isBinaryMarker(value, keys))
                throw new TypeError('invalid object binary marker')
            if (isBinaryMarker(value, keys)) {
                const reference = Object.getOwnPropertyDescriptor(value, '$binary')
                const index = reference?.value
                if (!reference || !Object.hasOwn(reference, 'value') ||
                    !Number.isSafeInteger(index) || index < 0 || index >= entries.length)
                    throw new TypeError('invalid object binary reference')
                if (!reference.writable)
                    throw new TypeError('object binary reference must be writable')
                references.add(index)
                markers.push({ marker: value, index })
                continue
            }

            if (value !== null && typeof value === 'object') pending.push(value)
        }
    }

    if (references.size !== entries.length)
        throw new TypeError('unreferenced object binary section')

    for (let index = 0; index < entries.length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(entries, String(index))
        const data = descriptor?.value
        if (!descriptor || !Object.hasOwn(descriptor, 'value') || !(data instanceof Uint8Array))
            throw new TypeError('invalid object binary entry')
        if (typeof SharedArrayBuffer !== 'undefined' && data.buffer instanceof SharedArrayBuffer)
            throw new TypeError('shared binary buffers are unsupported')
        dataEntries.push(data)
    }

    const ids = dataEntries.map(() => uuidValue())
    for (const { marker, index } of markers) marker.$binary = ids[index]
    delete object.$binary

    const normalized = {
        object,
        binaries: dataEntries.map((data, index) => ({ uuid: ids[index], data }))
    }
    const record = { object, references: new Set(ids), used: false, active: true }
    normalizedBinaryObjects.set(normalized, record)
    currentBinaryNormalization.set(object, record)
    return normalized
}
