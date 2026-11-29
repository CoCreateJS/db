export const isCapacitySignal = value => value?.code === 'DB_CAPACITY_EXCEEDED' || value?.errorCode === 'DB_CAPACITY_EXCEEDED'

export function makeRequestTimeoutError({ workerId, requestType, operationId, timeoutMs }) {
    return Object.assign(new Error(`Worker ${workerId} ${requestType} request timed out after ${timeoutMs}ms`),
        { code: 'REQUEST_TIMEOUT', workerId, requestType, operationId, timeoutMs })
}

export function classifyOperationStatus(status) {
    if (status?.state === 'succeeded') return 'verified-success'
    if (status?.state === 'capacity') return 'verified-capacity-signal'
    if (status?.state === 'failed') return 'verified-failure'
    if (status?.state === 'running') return 'outcome-pending'
    return 'verified-not-started'
}

export function classifyWorkerExit({ code, signal, expected = false } = {}) {
    if (expected) return 'expected-shutdown'
    if (signal) return 'terminated-by-signal'
    if (code !== null && code !== undefined && code !== 0) return 'process-crash'
    if (code === 0) return 'unexpected-clean-exit'
    return 'worker-unresponsive'
}
