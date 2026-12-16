export function defaultConfiguration() {
    return {
        version: '1.0.0',
        seeds: {
            storage: {},
            database: { parent: 'storage' },
            array: { parent: 'database' },
            object: { parent: 'array' },
            index: { parent: 'array' }
        },
        harvest: { enabled: true, startAt: 75, stopAt: 50 },
        capacity: { enabled: true, rejectAt: 85, resumeAt: 80 }
    }
}
