import { containsBinaryReference, isBinaryPath } from './binary.js'
import { get, indexValue, sameIndexValue } from './tree/leaves.js'

const types = new Set(['number', 'string', 'boolean', 'array', 'object', 'null'])

function type({ key, value, option }) {
    if (!types.has(option)) return `Unsupported type for ${key}: ${option}`
    if (value === undefined) return
    const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
    if (actual !== option || (option === 'number' && !Number.isFinite(value)))
        return `${key} must be of type ${option}`
}

const handlers = Object.assign(Object.create(null), { type })

export default async function validateIndexes(object, definitions, context) {
    const errors = []
    const conflicts = []
    const unique = Object.create(null)
    let affectedUniqueIndex = false
    for (const [key, options] of Object.entries(definitions)) {
        let value = object
        for (const part of key.split('.')) {
            value = value?.[part]
        }
        for (const [name, option] of Object.entries(options)) {
            if (name === 'unique') {
                if (typeof option !== 'boolean') errors.push(`Invalid unique option for ${key}`)
                else if (option && isBinaryPath(key)) errors.push(`Unique index cannot target internal binary reference paths: ${key}`)
                else if (option && value !== undefined && containsBinaryReference(value))
                    errors.push(`Unique index cannot validate persistent binary references: ${key}`)
                else if (option) {
                    const previous = context?.previous === undefined ? undefined : get(context.previous, key)
                    const unchanged = context?.previous !== undefined &&
                        sameIndexValue(indexValue(previous), indexValue(value))
                    if (!unchanged && (value !== undefined || previous !== undefined)) affectedUniqueIndex = true
                    if (value !== undefined && !unchanged) unique[key] = value
                }
                continue
            }
            const handler = handlers[name]
            if (!handler) {
                errors.push(`Unsupported index: ${name}`)
                continue
            }
            const error = await handler({ key, value, option, object, context })
            if (error) errors.push(error)
        }
    }
    if (!errors.length && Object.keys(unique).length) {
        if (typeof context?.isUnique !== 'function') errors.push('Unique validation is unavailable')
        else {
            const result = await context.isUnique(unique, context.previous?.uuid, context.request, {
                origin: context.origin, incoming: context.incoming, participant: context.participant,
                candidate: object, operation: context.operation, candidateTimestamp: context.candidateTimestamp,
                pendingOrigin: context.pendingOrigin, runLocalOnly: context.runLocalOnly
            })
            for (const key of Object.keys(unique)) {
                if (result?.[key] === false) {
                    errors.push(`${key} must be unique`)
                    conflicts.push(...(result.conflicts ?? []).filter(conflict => conflict.key === key))
                }
                else if (result?.[key] !== true) errors.push(`Unable to confirm uniqueness for ${key}`)
            }
        }
    }
    if (conflicts.length) Object.defineProperty(errors, 'validationConflicts', { value: conflicts })
    Object.defineProperty(errors, 'affectedUniqueIndex', { value: affectedUniqueIndex })
    return errors
}
