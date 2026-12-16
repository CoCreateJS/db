export const affinityServers = 10_000
export const affinityClusters = 100

export function createServerAffinityFixture() {
    return Array.from({ length: affinityServers }, (_, rank) => {
        const cluster = Math.floor(rank / (affinityServers / affinityClusters))
        const slot = rank % (affinityServers / affinityClusters)
        return {
            uuid: `server-${String(rank).padStart(5, '0')}`,
            cluster: `cluster-${String(cluster).padStart(3, '0')}`,
            slot,
            load: slot * affinityClusters + cluster,
            active: true,
            metrics: { requests: (rank * 19) % 50_000, connections: slot + 1 }
        }
    })
}

export function leastLoadedServers(servers) {
    const selected = new Map()
    for (const server of servers) {
        const previous = selected.get(server.cluster)
        if (!previous || server.load < previous.load) selected.set(server.cluster, server)
    }
    return [...selected.values()].sort((a, b) => a.load - b.load)
}
