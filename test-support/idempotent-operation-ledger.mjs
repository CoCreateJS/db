/** Bounded per-worker outcome cache for retryable IPC mutation batches. */
export class IdempotentOperationLedger {
    constructor(limit = 64) {
        if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError('Operation ledger limit must be a positive integer')
        this.limit = limit
        this.operations = new Map()
    }

    status(id) {
        const operation = this.operations.get(id)
        return operation ? { state: operation.state, value: operation.value, error: operation.error,
            attempts: operation.attempts, startedAt: operation.startedAt, completedAt: operation.completedAt } : { state: 'unknown' }
    }

    execute(id, run) {
        if (typeof id !== 'string' || !id) throw Object.assign(new Error('A stable operationId is required'), { code: 'INVALID_OPERATION_ID' })
        if (typeof run !== 'function') throw new TypeError('An operation function is required')
        const previous = this.operations.get(id)
        if (previous?.state === 'succeeded') return Promise.resolve(previous.value)
        if (previous?.state === 'running') return previous.promise
        if (previous?.state === 'failed') return Promise.reject(Object.assign(new Error(previous.error.message), previous.error))
        const operation = { state: 'running', attempts: (previous?.attempts ?? 0) + 1, startedAt: Date.now() }
        this.operations.set(id, operation)
        operation.promise = Promise.resolve().then(run).then(value => {
            operation.state = 'succeeded'
            operation.value = value
            operation.completedAt = Date.now()
            return value
        }, error => {
            operation.state = error.code === 'DB_CAPACITY_EXCEEDED' ? 'capacity' : 'failed'
            operation.error = { code: error.code ?? 'DB_OPERATION_FAILED', message: error.message || String(error), capacity: error.capacity }
            operation.completedAt = Date.now()
            throw error
        }).finally(() => this.#trim(id))
        return operation.promise
    }

    #trim(currentId) {
        while (this.operations.size > this.limit) {
            const candidate = [...this.operations].find(([id, operation]) => id !== currentId && operation.state !== 'running')
            if (!candidate) return
            this.operations.delete(candidate[0])
        }
    }
}

export default IdempotentOperationLedger
