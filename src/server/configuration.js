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
        persistence: { enabled: true, path: undefined },
        branch: { length: 1024, bytes: 0 },
        root: { length: 5120, bytes: 0 },
        harvest: { enabled: true, startAt: 75, stopAt: 50 },
        capacity: { enabled: true, rejectAt: 85, resumeAt: 80 }
    }
}
