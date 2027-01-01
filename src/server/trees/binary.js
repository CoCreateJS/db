import { decodeContent, encodeContent, uuid } from '@cocreate/utils'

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
    const byteRanges = normalized?.byteRanges
    const byteStrings = normalized?.byteStrings
    if (!resources?.length && !byteStrings?.size) return object
    const references = normalized?.references ?? binaryReferences(object)
    if (!references?.size && !byteRanges?.size && !byteStrings?.size) return object
    const indexes = new Map()
    let rangeIndexes
    const binaries = []
    for (const { uuid, data, key } of resources ?? []) {
        if (key !== undefined) {
            rangeIndexes ??= new Map()
            if (rangeIndexes.has(key)) continue
            rangeIndexes.set(key, binaries.length)
            binaries.push(data)
            continue
        }
        if (!references?.has(uuid) || indexes.has(uuid)) continue
        indexes.set(uuid, binaries.length)
        binaries.push(data)
    }
    for (const uuid of references ?? [])
        if (!indexes.has(uuid)) throw new TypeError('missing created binary resource')

    const response = detached ? object : structuredClone(object)
    const visited = new WeakSet()
    const trackPaths = Boolean(byteRanges?.size || byteStrings?.size)
    const pending = trackPaths ? [response, ''] : [response]
    while (pending.length) {
        const currentPath = trackPaths ? pending.pop() : undefined
        const current = pending.pop()
        if (current === null || typeof current !== 'object' || visited.has(current)) continue
        visited.add(current)
        if (ArrayBuffer.isView(current) || current instanceof ArrayBuffer) continue
        for (const key of Object.keys(current)) {
            const value = current[key]
            const valuePath = currentPath === undefined ? undefined : currentPath ? `${currentPath}.${key}` : key
            if (isBinaryReference(value)) {
                if (byteStrings?.has(valuePath)) {
                    current[key] = byteStrings.get(valuePath)
                    continue
                }
                const rangeKey = valuePath === undefined ? undefined : byteRanges?.get(valuePath)
                const index = rangeKey === undefined ? indexes.get(value.$binary) : rangeIndexes?.get(rangeKey)
                if (index === undefined) throw new TypeError('missing created binary resource')
                value.$binary = index
            } else if (value !== null && typeof value === 'object') {
                if (currentPath === undefined) pending.push(value)
                else pending.push(value, valuePath)
            }
        }
    }
    if (binaries.length) response.$binary = binaries
    return response
}

export function binaryReferences(object, occurrences) {
    let references
    const collectOccurrences = Array.isArray(occurrences)
    const visited = new WeakSet()
    const pending = collectOccurrences ? [object, undefined, ''] : [object, undefined]
    const step = collectOccurrences ? 3 : 2
    const addReference = (uuid, path, marker) => {
        references ??= new Set()
        references.add(uuid)
        if (collectOccurrences) occurrences.push({ uuid, path, marker })
    }
    for (let index = 0; index < pending.length; index += step) {
        const current = pending[index]
        if (current === null || typeof current !== 'object' || visited.has(current)) continue
        visited.add(current)
        const keys = pending[index + 1] ?? Object.keys(current)
        const currentPath = collectOccurrences ? pending[index + 2] : undefined
        if (isRecord(current) && keys.length === 1 && keys[0] === '$binary') {
            const descriptor = Object.getOwnPropertyDescriptor(current, '$binary')
            if (descriptor && Object.hasOwn(descriptor, 'value') &&
                typeof descriptor.value === 'string' && descriptor.value.length > 0) {
                addReference(descriptor.value, currentPath, current)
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
                    const childPath = collectOccurrences ? (currentPath ? `${currentPath}.${key}` : key) : undefined
                    addReference(childDescriptor.value, childPath, value)
                    continue
                }
            }
            if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) continue
            if (collectOccurrences) pending.push(value, childKeys, currentPath ? `${currentPath}.${key}` : key)
            else pending.push(value, childKeys)
        }
    }
    return references
}

function binaryReadKey(organizationId, seeds, uuid, range) {
    return JSON.stringify([organizationId, seeds.storage, seeds.database, seeds.array, uuid,
        range ? ['range', range.position, Object.hasOwn(range, 'length') ? range.length : 'omitted'] : ['full']])
}

async function readResource(uuid, persistence, organizationId, seeds, range, retrievals) {
    if (!range && !retrievals) {
        const data = await persistence.execute({ operation: 'read', kind: 'binary', organizationId, seeds, uuid, bytes: true })
        if (data === undefined) throw new Error(`Missing binary resource: ${uuid}`)
        if (!(data instanceof Uint8Array) || typeof SharedArrayBuffer !== 'undefined' && data.buffer instanceof SharedArrayBuffer)
            throw new TypeError(`Invalid binary resource: ${uuid}`)
        return data
    }
    const key = binaryReadKey(organizationId, seeds, uuid, range)
    let pending = retrievals?.get(key)
    if (!pending) {
        pending = (async () => {
            const data = await persistence.execute({ operation: 'read', kind: 'binary', organizationId,
                seeds, uuid, bytes: true, ...(range ? { position: range.position,
                    ...(Object.hasOwn(range, 'length') ? { length: range.length } : {}) } : {}) })
            if (data === undefined) throw new Error(`Missing binary resource: ${uuid}`)
            if (!(data instanceof Uint8Array) || typeof SharedArrayBuffer !== 'undefined' && data.buffer instanceof SharedArrayBuffer)
                throw new TypeError(`Invalid binary resource: ${uuid}`)
            return range && data.constructor !== Uint8Array
                ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : data
        })()
        retrievals?.set(key, pending)
    }
    return pending
}

async function readResources(references, persistence, organizationId, seeds, retrievals) {
    const binaries = []
    for (const uuid of references)
        binaries.push({ uuid, data: await readResource(uuid, persistence, organizationId, seeds, undefined, retrievals) })
    return { binaries, references }
}

/** Read the distinct managed resources referenced by one application object. */
export function readObjectBinaries(object, persistence, { organizationId, seeds } = {}, authorizedObject = object,
    available = [], references = binaryReferences(object), byteModifiers, occurrences, retrievals) {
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

    const fullReferences = byteModifiers?.size ? new Set() : references
    let ranged, byteRanges, byteStrings
    if (byteModifiers?.size) {
        ranged = new Map()
        byteRanges = new Map()
        byteStrings = new Map()
        const occurrenceUuids = new Set()
        for (const occurrence of occurrences ?? []) {
            occurrenceUuids.add(occurrence.uuid)
            const modifier = byteModifiers.get(occurrence.path)
            if (!modifier) { fullReferences.add(occurrence.uuid); continue }
            const key = JSON.stringify([occurrence.uuid, modifier.position,
                Object.hasOwn(modifier, 'length') ? modifier.length : 'omitted'])
            const outputKey = JSON.stringify([key, modifier.type])
            if (modifier.type === 'string') {
                let entry = ranged.get(key)
                if (!entry) ranged.set(key, entry = { uuid: occurrence.uuid, modifier, outputs: new Map() })
                entry.outputs.set(occurrence.path, modifier)
            } else {
                byteRanges.set(occurrence.path, outputKey)
                let entry = ranged.get(key)
                if (!entry) ranged.set(key, entry = { uuid: occurrence.uuid, modifier, outputs: new Map() })
                entry.outputs.set(outputKey, modifier)
            }
        }
        for (const uuid of references) if (!occurrenceUuids.has(uuid)) fullReferences.add(uuid)
    } else for (const uuid of references) fullReferences.add(uuid)

    const supplied = new Map()
    for (const resource of available) {
        if (!resource || typeof resource.uuid !== 'string' || !fullReferences.has(resource.uuid)) continue
        supplied.set(resource.uuid, resource)
    }
    const scope = { storage, database, array }
    const retained = [...fullReferences].filter(uuid => !supplied.has(uuid))
    const full = retained.length ? readResources(retained, persistence, organizationId, scope, retrievals) : { binaries: [] }
    return Promise.resolve(full).then(async ({ binaries }) => {
        const partial = []
        for (const { uuid, modifier, outputs } of ranged?.values() ?? []) {
            const data = await readResource(uuid, persistence, organizationId, scope, modifier, retrievals)
            for (const [outputKey, outputModifier] of outputs) {
                if (outputModifier.type === 'string') {
                    byteStrings.set(outputKey, encodeContent({ value: data,
                        format: outputModifier.encoding === 'utf8' ? 'text' : outputModifier.encoding }))
                    continue
                }
                const converted = outputModifier.type === 'Uint8Array' ? data
                    : outputModifier.type === 'ArrayBuffer'
                        ? decodeContent({ value: data, format: 'arraybuffer' })
                        : decodeContent({ value: data, format: 'typedarray', type: outputModifier.type })
                partial.push({ uuid, key: outputKey, data: converted })
            }
        }
        return { binaries: [...supplied.values(), ...binaries, ...partial], references: fullReferences,
            ...(byteRanges?.size ? { byteRanges } : {}), ...(byteStrings?.size ? { byteStrings } : {}) }
    })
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
