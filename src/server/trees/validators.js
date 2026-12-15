const handlers = Object.create(null)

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
