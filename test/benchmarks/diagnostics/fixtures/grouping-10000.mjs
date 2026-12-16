export const groupingRecords = 10_000

export function createGroupingFixture() {
    return Array.from({ length: groupingRecords }, (_, rank) => ({
        uuid: `group-${String(rank).padStart(5, '0')}`,
        rank,
        active: rank % 5 !== 0,
        cluster: {
            id: `cluster-${String(rank % 100).padStart(3, '0')}`,
            region: `region-${Math.floor(rank / 100) % 10}`
        },
        profile: {
            city: `city-${rank % 37}`,
            team: `team-${rank % 20}`
        },
        payload: `group-payload-${rank}`
    }))
}
