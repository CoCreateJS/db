export const projectionRecords = 10_000

export function createProjectionFixture() {
    return Array.from({ length: projectionRecords }, (_, rank) => ({
        uuid: `projection-${String(rank).padStart(5, '0')}`,
        rank,
        active: rank % 5 !== 0,
        identity: {
            name: `server-${rank}`,
            email: `server-${rank}@example.test`,
            secret: `secret-${rank}`
        },
        location: {
            cluster: `cluster-${String(rank % 100).padStart(3, '0')}`,
            region: `region-${Math.floor(rank / 100) % 10}`,
            coordinates: { x: rank % 1000, y: Math.floor(rank / 1000) }
        },
        metrics: { score: (rank * 17) % 10_000, requests: rank % 251 },
        payload: `projection-payload-${rank}`
    }))
}
