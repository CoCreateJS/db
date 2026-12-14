const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

export function defaultConfiguration() {
    return {
        version: '1.0.0',
        roots: {
            storage: {},
            database: { parent: 'storage' },
            array: { parent: 'database' },
            object: { parent: 'array' },
            index: { parent: 'array' }
        },
        indexes: [],
        harvest: { enabled: true, startAt: 75, stopAt: 50 },
        capacity: { enabled: true, rejectAt: 85, resumeAt: 80 }
    }
}

export function createConfiguration(config = {}) {
    const defaults = defaultConfiguration()
    if (!isRecord(config)) throw new TypeError('DB configuration must be an object')
    const roots = config.roots === undefined ? defaults.roots : config.roots
    if (!isRecord(roots)) throw new TypeError('roots must be an object')
    const indexes = config.indexes ?? []
    if (!Array.isArray(indexes)) throw new TypeError('indexes must be an array')
    return {
        ...config,
        version: config.version ?? defaults.version,
        roots: structuredClone(roots),
        indexes: structuredClone(indexes)
    }
}
