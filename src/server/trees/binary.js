import { uuid } from '@cocreate/utils'

const uuidValue = () => uuid().replaceAll('-', '')
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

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

/** Reconstruct an application object from the referenced managed resources.
 * `detached` lets read finishing reuse an object it already owns.
 */
export function applicationResponse(object, normalized, detached = false) {
    const resources = normalized?.binaries
    if (!resources?.length) return object

    const references = normalized.references ?? binaryReferences(object)
    if (!references?.size) return object
    const indexes = new Map()
    const binaries = []
    for (const { uuid, data } of resources) {
        if (!references.has(uuid) || indexes.has(uuid)) continue
        indexes.set(uuid, binaries.length)
        binaries.push(data)
    }
    for (const uuid of references)
        if (!indexes.has(uuid)) throw new TypeError('missing created binary resource')

    const response = detached ? object : structuredClone(object)
    const visited = new WeakSet()
    const pending = [response]
    while (pending.length) {
        const current = pending.pop()
        if (current === null || typeof current !== 'object' || visited.has(current)) continue
        visited.add(current)
        if (ArrayBuffer.isView(current) || current instanceof ArrayBuffer) continue
        for (const key of Object.keys(current)) {
            const value = current[key]
            if (isBinaryReference(value)) {
                const index = indexes.get(value.$binary)
                if (index === undefined) throw new TypeError('missing created binary resource')
                value.$binary = index
            } else if (value !== null && typeof value === 'object') pending.push(value)
        }
    }
    response.$binary = binaries
    return response
}

export function binaryReferences(object) {
    let references
    const visited = new WeakSet()
    const pending = [object, undefined]
    for (let index = 0; index < pending.length; index += 2) {
        const current = pending[index]
        if (current === null || typeof current !== 'object' || visited.has(current)) continue
        visited.add(current)
        const keys = pending[index + 1] ?? Object.keys(current)
        if (isRecord(current) && keys.length === 1 && keys[0] === '$binary') {
            const descriptor = Object.getOwnPropertyDescriptor(current, '$binary')
            if (descriptor && Object.hasOwn(descriptor, 'value') &&
                typeof descriptor.value === 'string' && descriptor.value.length > 0) {
                references ??= new Set()
                references.add(descriptor.value)
                continue
            }
        }
        if (ArrayBuffer.isView(current) || current instanceof ArrayBuffer) continue
        for (const key of keys) {
            const descriptor = Object.getOwnPropertyDescriptor(current, key)
            if (!descriptor || !Object.hasOwn(descriptor, 'value'))
                throw new TypeError('binary resource reads do not support accessors')
            const value = descriptor.value
            if (value === null || typeof value !== 'object') continue
            const childKeys = Object.keys(value)
            if (isRecord(value) && childKeys.length === 1 && childKeys[0] === '$binary') {
                const childDescriptor = Object.getOwnPropertyDescriptor(value, '$binary')
                if (childDescriptor && Object.hasOwn(childDescriptor, 'value') &&
                    typeof childDescriptor.value === 'string' && childDescriptor.value.length > 0) {
                    references ??= new Set()
                    references.add(childDescriptor.value)
                    continue
                }
            }
            if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) continue
            pending.push(value, childKeys)
        }
    }
    return references
}

async function readResources(references, persistence, organizationId, seeds) {
    const binaries = []
    for (const uuid of references) {
        const data = await persistence.execute({ operation: 'read', kind: 'binary', organizationId,
            seeds, uuid, bytes: true })
        if (data === undefined) throw new Error(`Missing binary resource: ${uuid}`)
        if (!(data instanceof Uint8Array) || typeof SharedArrayBuffer !== 'undefined' && data.buffer instanceof SharedArrayBuffer)
            throw new TypeError(`Invalid binary resource: ${uuid}`)
        binaries.push({ uuid, data })
    }
    return { binaries, references }
}

/** Read the distinct managed resources referenced by one application object. */
export function readObjectBinaries(object, persistence, { organizationId, seeds } = {}, authorizedObject = object,
    available = [], references = binaryReferences(object)) {
    if (!references?.size) return undefined
    if (authorizedObject !== object) {
        const authorized = binaryReferences(authorizedObject)
        for (const uuid of references)
            if (!authorized?.has(uuid)) throw new Error('Read response contains an unauthorized binary reference')
    }

    if (typeof persistence?.execute !== 'function') throw new TypeError('binary resource reads require persistence')
    const { storage, database, array } = seeds ?? {}
    if (typeof organizationId !== 'string' || !organizationId ||
        typeof storage !== 'string' || !storage || typeof database !== 'string' || !database ||
        typeof array !== 'string' || !array)
        throw new TypeError('binary resource reads require organization and array scope')

    const supplied = new Map()
    for (const resource of available) {
        if (!resource || typeof resource.uuid !== 'string' || !references.has(resource.uuid)) continue
        supplied.set(resource.uuid, resource)
    }
    const retained = [...references].filter(uuid => !supplied.has(uuid))
    if (!retained.length) return { binaries: [...supplied.values()], references }
    return readResources(retained, persistence, organizationId, { storage, database, array }).then(({ binaries }) => ({
        binaries: [...supplied.values(), ...binaries], references
    }))
}

/** Normalize CoSON object-local binary references without copying their bytes.
 * The input object is mutated only after its complete representation validates.
 */
export function normalizeObjectBinaries(object) {
    if (!isRecord(object)) throw new TypeError('object must be an object')
    const collection = Object.getOwnPropertyDescriptor(object, '$binary')
    if (!collection) return object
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
    return normalized
}

/** Give one normalized binary-bearing update independent references for one Leaf.
 * The normalized object contains only small reference markers; resource byte views stay shared.
 */
export function cloneNormalizedBinaries(normalized) {
    if (!isRecord(normalized?.object) || !Array.isArray(normalized.binaries))
        throw new TypeError('invalid normalized binary update')
    const ids = new Map(normalized.binaries.map(({ uuid }) => [uuid, uuidValue()]))
    const cloned = new WeakMap()
    const clone = current => {
        if (current === null || typeof current !== 'object' || ArrayBuffer.isView(current) || current instanceof ArrayBuffer)
            return current
        if (cloned.has(current)) return cloned.get(current)
        const keys = Object.keys(current)
        if (isBinaryReference(current, keys)) {
            const uuid = ids.get(current.$binary)
            if (!uuid) throw new TypeError('invalid normalized binary reference')
            const reference = { $binary: uuid }
            cloned.set(current, reference)
            return reference
        }
        const object = Array.isArray(current) ? [] : Object.create(Object.getPrototypeOf(current))
        cloned.set(current, object)
        for (const key of keys) {
            const descriptor = Object.getOwnPropertyDescriptor(current, key)
            if (!descriptor || !Object.hasOwn(descriptor, 'value'))
                throw new TypeError('normalized binary updates do not support accessors')
            Object.defineProperty(object, key, {
                value: clone(descriptor.value), enumerable: descriptor.enumerable,
                configurable: true, writable: true
            })
        }
        return object
    }
    const object = clone(normalized.object)
    return {
        object,
        binaries: normalized.binaries.map(({ uuid, data }) => ({ uuid: ids.get(uuid), data }))
    }
}
