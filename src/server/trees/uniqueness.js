const uuid7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function mutationTimestamp(object) {
    const value = object?.updated?.on ?? object?.created?.on
    if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
    if (typeof value !== 'string' || !value.trim()) return undefined
    const numeric = /^-?\d+(?:\.\d+)?$/.test(value) ? Number(value) : Date.parse(value)
    return Number.isFinite(numeric) ? numeric : undefined
}

/** Compare only mutation metadata whose association with the mutation is known. */
export function compareMutationPrecedence(incoming, existing) {
    const incomingTime = mutationTimestamp(incoming?.object)
    const existingTime = mutationTimestamp(existing?.object)
    if (incomingTime === undefined || existingTime === undefined)
        return { status: 'undetermined', reason: 'timestamp-unavailable' }
    if (incomingTime !== existingTime)
        return { status: 'determined', winner: incomingTime < existingTime ? 'incoming' : 'existing', by: 'timestamp' }
    if (incoming?.participantKnown !== true || existing?.participantKnown !== true)
        return { status: 'undetermined', reason: 'origin-participant-unverified' }
    const incomingServer = incoming.origin?.serverId
    const existingServer = existing.origin?.serverId
    if (typeof incomingServer !== 'string' || !uuid7.test(incomingServer) ||
        typeof existingServer !== 'string' || !uuid7.test(existingServer))
        return { status: 'undetermined', reason: 'server-uuid7-unavailable' }
    if (incomingServer.toLowerCase() !== existingServer.toLowerCase())
        return { status: 'determined', winner: incomingServer.toLowerCase() < existingServer.toLowerCase() ? 'incoming' : 'existing', by: 'serverId' }
    const workerId = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
    const incomingWorker = workerId(incoming.origin?.workerId)
    const existingWorker = workerId(existing.origin?.workerId)
    if (incomingWorker === undefined || existingWorker === undefined)
        return { status: 'undetermined', reason: 'worker-id-unavailable' }
    if (incomingWorker !== existingWorker)
        return { status: 'determined', winner: incomingWorker < existingWorker ? 'incoming' : 'existing', by: 'workerId' }
    return { status: 'undetermined', reason: 'identical-precedence-metadata' }
}

export function isLocalMutationOrigin(origin, participant) {
    if (origin?.serverId == null || participant?.serverId == null ||
        String(origin.serverId) !== String(participant.serverId)) return false
    const originWorker = origin.workerId == null ? undefined : Number(origin.workerId)
    const localWorker = participant.workerId == null ? undefined : Number(participant.workerId)
    return originWorker === localWorker
}
