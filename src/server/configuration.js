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
