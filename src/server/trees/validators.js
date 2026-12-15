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
    for (const [key, options] of Object.entries(definitions)) {
        let value = object
        for (const part of key.split('.')) {
            value = value?.[part]
        }
        for (const [name, option] of Object.entries(options)) {
            const handler = handlers[name]
            if (!handler) {
                errors.push(`Unsupported index: ${name}`)
                continue
            }
            const error = await handler({ key, value, option, object, context })
            if (error) errors.push(error)
        }
    }
    return errors
}
