import { removeFixture } from '../test/benchmarks/shared/remove-fixture.mjs'
import { PerformanceObserver } from 'node:perf_hooks'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import { mkdtemp } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import Disk from '../src/persistence/server.js'
import DB from '../src/index.js'
import { databaseRuntimes } from '../src/runtime.js'
import { IdempotentOperationLedger } from './idempotent-operation-ledger.mjs'
import { nodeMemory } from '../test/benchmarks/shared/node-memory.mjs'
import { waitForIdle, waitForIndex } from '../test/benchmarks/shared/wait-for-index.mjs'

const workerId = Number(process.env.BENCH_WORKER_ID)
const organizationId = process.env.BENCH_ORGANIZATION_ID
const recordCount = Number(process.env.BENCH_RECORDS_PER_WORKER)
const idMode = process.env.BENCH_ID_MODE ?? 'supplied'
const platformOrganizationId = process.env.BENCH_PLATFORM_ORGANIZATION_ID || undefined
const bootstrapRoots = process.env.BENCH_ROOTS_JSON ? JSON.parse(process.env.BENCH_ROOTS_JSON) : undefined
const arrayName = process.env.BENCH_ARRAY_NAME ?? 'records'
const uuidInputs = { supplied: 0, generated: 0 }
const identityInputs = { uuidSupplied: 0, uuidGenerated: 0, objectIdSupplied: 0, objectIdGenerated: 0 }
let originalUuid, sampleUuid
const persistenceMode = process.env.BENCH_PERSISTENCE ?? 'local'
const configuredPersistenceRoot = process.env.BENCH_PERSISTENCE_ROOT
const persistenceDirectory = configuredPersistenceRoot ? resolve(configuredPersistenceRoot) :
    await mkdtemp(join(tmpdir(), `cocreate-db-worker-affinity-${workerId}-`))
const filesystemStats = {}
const fileKind = path => /\/leaves\.log(?:\.|$)/.test(path) ? 'log' : path.includes('/leaf/') ? 'leaf' : path.includes('/branch/') ? 'branch' : 'config'
const fileMethods = ['writeFile', 'rename', 'access', 'readFile', 'unlink', 'mkdir', 'open']
const nativeFileMethods = Object.fromEntries(fileMethods.map(method => [method, fs[method]]))
for (const method of fileMethods) {
    fs[method] = async (...args) => {
        const path = String(args[0])
        const tracked = path.startsWith(`${persistenceDirectory}/`)
        const stats = tracked ? filesystemStats[`${fileKind(path)}.${method}`] ??=
            { startedCalls: 0, payloadBytesStarted: 0, payloadBytesCompleted: 0, completedCalls: 0, failedCalls: 0 } : undefined
        const data = args[1]
        const bytes = method === 'writeFile' && tracked
            ? typeof data === 'string' ? Buffer.byteLength(data, args[2]?.encoding ?? args[2] ?? 'utf8') : data?.byteLength ?? 0
            : 0
        if (stats) { stats.startedCalls++; stats.payloadBytesStarted += bytes }
        try {
            const result = await nativeFileMethods[method](...args)
            if (stats) { stats.completedCalls++; stats.payloadBytesCompleted += bytes }
            return result
        } catch (error) {
            if (stats) stats.failedCalls++
            throw error
        }
    }
}
syncBuiltinESMExports()
const adapter = persistenceMode === 'disabled' ? undefined : persistenceMode === 'noop' ? { queue: Object.create(null), execute({ operation }) {
    if (operation === 'read') return undefined
    if (operation === 'has') return false
    if (operation === 'list') return []
    return true
} } : await Disk.init({ directory: persistenceDirectory })
const gc = { count: 0, durationMs: 0, major: 0 }
const gcObserver = new PerformanceObserver(list => { for (const entry of list.getEntries()) {
    gc.count++; gc.durationMs += entry.duration; if (entry.detail.kind === 4) gc.major++
} })
gcObserver.observe({ entryTypes: ['gc'] })
const persistenceStats = { leafExistenceChecks: 0, leafExistenceWaitMs: 0, maxLeafExistenceWaitMs: 0, submittedRequests: 0, fulfilledRequests: 0, failedRequests: 0, outstandingRequests: 0, submittedWriteBytes: 0,
    submittedRequestsByKind: {}, submittedWriteBytesByKind: {}, outstandingRequestsByKind: {},
    supersededRequestsByKind: {}, cancelledRequestsByKind: {}, failures: {} }
const resetPersistenceStats = () => {
    for (const key of ['leafExistenceChecks', 'leafExistenceWaitMs', 'maxLeafExistenceWaitMs', 'submittedRequests', 'fulfilledRequests',
        'failedRequests', 'outstandingRequests', 'submittedWriteBytes']) persistenceStats[key] = 0
    for (const key of ['submittedRequestsByKind', 'submittedWriteBytesByKind', 'outstandingRequestsByKind',
        'supersededRequestsByKind', 'cancelledRequestsByKind', 'failures']) persistenceStats[key] = {}
    delete persistenceStats.mutationReturnContract
}
const persistence = adapter ? { queue: adapter.queue, execute(request) {
    const existenceStarted = request.kind === 'leaf' && request.operation === 'has' ? performance.now() : undefined
    const tracked = typeof request.operation === 'string'
    const key = `${request.kind ?? 'unknown'}.${request.operation ?? 'unknown'}`
    if (tracked) {
        persistenceStats.submittedRequests++
        persistenceStats.outstandingRequests++
        persistenceStats.outstandingRequestsByKind[key] = (persistenceStats.outstandingRequestsByKind[key] ?? 0) + 1
        persistenceStats.submittedRequestsByKind[key] = (persistenceStats.submittedRequestsByKind[key] ?? 0) + 1
        if (request.operation === 'write') {
            const bytes = Buffer.byteLength(typeof request.data === 'string' ? request.data : JSON.stringify(request.data ?? null))
            persistenceStats.submittedWriteBytes += bytes
            persistenceStats.submittedWriteBytesByKind[key] = (persistenceStats.submittedWriteBytesByKind[key] ?? 0) + bytes
        }
    }
    const finish = value => {
        if (existenceStarted !== undefined) {
            const elapsed = performance.now() - existenceStarted
            persistenceStats.leafExistenceChecks++
            persistenceStats.leafExistenceWaitMs += elapsed
            persistenceStats.maxLeafExistenceWaitMs = Math.max(persistenceStats.maxLeafExistenceWaitMs, elapsed)
        }
        persistenceStats.fulfilledRequests++
        persistenceStats.outstandingRequests--
        persistenceStats.outstandingRequestsByKind[key]--
        return value
    }
    const failure = error => {
        persistenceStats.failedRequests++
        persistenceStats.outstandingRequests--
        persistenceStats.outstandingRequestsByKind[key]--
        const failure = `${key}:${error.code ?? error.name ?? 'Error'}`
        persistenceStats.failures[failure] = (persistenceStats.failures[failure] ?? 0) + 1
        throw error
    }
    // Count the old intent being replaced, not the new request doing replacement.
    const bucket = request.kind === 'leaf' ? 'leaves' : request.kind === 'branch' ? 'branches' : 'roots'
    const previous = adapter.queue[request.primary]?.[bucket]?.[request.uuid]
    let value
    try { value = adapter.execute(request) } catch (error) { return failure(error) }
    if (value?.superseded && previous) {
        const oldKey = `${previous.kind}.${previous.operation}`
        persistenceStats.supersededRequestsByKind[oldKey] = (persistenceStats.supersededRequestsByKind[oldKey] ?? 0) + 1
    }
    if (value?.cancelled && previous) {
        const oldKey = `${previous.kind}.${previous.operation}`
        persistenceStats.cancelledRequestsByKind[oldKey] = (persistenceStats.cancelledRequestsByKind[oldKey] ?? 0) + 1
    }
    if (request.operation === 'write' || request.operation === 'delete')
        persistenceStats.mutationReturnContract = value?.then ? 'completion-promise' : 'immediate-acceptance'
    return value?.then ? value.then(result => {
        if (result?.superseded) persistenceStats.supersededRequestsByKind[key] = (persistenceStats.supersededRequestsByKind[key] ?? 0) + 1
        if (result?.cancelled) persistenceStats.cancelledRequestsByKind[key] = (persistenceStats.cancelledRequestsByKind[key] ?? 0) + 1
        return finish(result)
    }, failure) : finish(value)
} } : undefined
const persistenceSnapshot = (queueDetails = true) => {
    const value = structuredClone(persistenceStats), queued = {}
    if (queueDetails) for (const group of Object.values(adapter?.queue ?? {}))
        for (const bucket of ['leaves', 'branches', 'roots']) for (const request of Object.values(group[bucket])) {
            const key = `${request.kind}.${request.operation}`
            queued[key] = (queued[key] ?? 0) + 1
        }
    value.outstandingRequestsByKind = queueDetails ? queued : null
    value.outstandingRequests = runtime.pendingPersistenceCount
    value.queueBreakdownMeasured = queueDetails
    value.fulfillmentMeaning = 'Mutation handoff or completion per mutationReturnContract; read result for reads. Use filesystem counters for completed I/O.'
    return value
}
const host = new EventEmitter()
host.id = `worker-affinity-${workerId}`
if (platformOrganizationId) host.uuid = platformOrganizationId
host.workerId = workerId
host.isPrimary = false
host.isWorker = true
const db = await DB.init(host, { prompt: false, persistence: persistence ?? false, size: 64,
    config: { ...(platformOrganizationId ? { uuid: platformOrganizationId } : {}),
        ...(bootstrapRoots ? { roots: bootstrapRoots } : {}),
        ...(configuredPersistenceRoot ? { path: persistenceDirectory } : {}), memory: {
        rejectAt: Number(process.env.BENCH_MEMORY_REJECT_AT ?? 85),
        resumeAt: Number(process.env.BENCH_MEMORY_RESUME_AT ?? 80)
    } } })
const runtime = databaseRuntimes.get(db)
const sendEnvelope = request => {
    if (request?.organization_id !== organizationId)
        throw new Error(`Worker ${workerId} must send organization_id ${organizationId} on every DB envelope`)
    if (Array.isArray(request.object) && request.object.some(object => object?.organization_id !== organizationId))
        throw new Error(`Worker ${workerId} create records must carry organization_id ${organizationId}`)
    return db.send(request)
}
const createOperations = new IdempotentOperationLedger(64)
const cpuStart = process.cpuUsage()
let acknowledgedRecords = 0
let closed = false

const send = (message, value) => process.send?.({ requestId: message.requestId, ok: true, value })
const fail = (message, error) => process.send?.({ requestId: message.requestId, ok: false,
    error: { message: error.message || String(error), stack: error.stack,
        code: error.errorCode ?? error.code ?? 'WORKER_OPERATION_FAILED', retryable: error.retryable === true,
        capacity: error.capacity, operationId: message.operationId } })
const snapshot = (queueDetails = true) => ({ workerId, organizationId, records: recordCount, pid: process.pid,
    acknowledgedRecords,
    pendingIndexCount: runtime.pendingIndexCount, pendingPersistenceCount: Object.values(adapter?.queue ?? {}).reduce((sum, group) => sum + group.size, 0),
    memory: process.memoryUsage(), peakRssBytes: process.resourceUsage().maxRSS * (process.platform === 'darwin' ? 1 : 1024),
    gc: { ...gc }, cpuUsage: process.cpuUsage(cpuStart), dbMemory: { ...runtime.memory }, persistenceRequests: persistenceSnapshot(queueDetails), uuidInputs: { ...uuidInputs },
    identityInputs: { ...identityInputs }, filesystem: structuredClone(filesystemStats) })

const telemetry = setInterval(() => host.emit('telemetry', {
    data: { serverId: host.id, workerId, timestamp: Date.now(), memory: nodeMemory() }
}), 1000)
const resources = setInterval(() => process.send?.({ event: 'resource', ...snapshot(false) }),
    Math.max(100, Number(process.env.BENCH_HEARTBEAT_INTERVAL_MS ?? 1000)))
const organization = await db.organizations.get(organizationId)
for (const key of Object.keys(filesystemStats)) delete filesystemStats[key]
resetPersistenceStats()
process.send({ event: 'ready', workerId, organizationId, pid: process.pid, memory: process.memoryUsage(), persistenceDirectory,
    roots: organization.roots, arrayName,
    temporaryPersistence: !configuredPersistenceRoot,
    memoryBaseline: { availableMemory: db.availableMemory, totalMemory: runtime.memory.totalMemory }, memoryPolicy: db.config.memory })

process.on('message', async message => {
    try {
        if (message.type === 'createBatch') {
            if (message.root?.organization_id !== organizationId)
                throw new Error(`Worker ${workerId} is pinned to ${organizationId}, not ${message.root?.organization_id}`)
            const operationId = message.operationId
            const value = await createOperations.execute(operationId, async () => {
                const batchUuidInputs = { supplied: 0, generated: 0 }
                const batchIdentityInputs = { uuidSupplied: 0, uuidGenerated: 0, objectIdSupplied: 0, objectIdGenerated: 0 }
                for (const record of message.records) {
                    if (idMode === 'generated') {
                        delete record.uuid
                        delete record._id
                    }
                    batchUuidInputs[record.uuid == null ? 'generated' : 'supplied']++
                    batchIdentityInputs[record.uuid == null ? 'uuidGenerated' : 'uuidSupplied']++
                    batchIdentityInputs[record._id == null ? 'objectIdGenerated' : 'objectIdSupplied']++
                }
                if (idMode === 'generated' && message.records.some(record => record.uuid !== undefined || record._id !== undefined))
                    throw new Error('Generated-ID benchmark requests must omit uuid and _id')
                const response = await sendEnvelope({ ...message.root, method: 'object.create', object: message.records })
                if (!response.success) throw Object.assign(new Error(response.error?.join('; ') || 'Batch create failed'), {
                    code: response.errorCode ?? 'DB_OPERATION_FAILED', retryable: response.retryable === true,
                    capacity: response.capacity
                })
                if (idMode === 'generated' && response.object.some(record => !record.uuid || !record._id))
                    throw new Error('DB did not generate both UUID and _id for every created object')
                for (const [source, count] of Object.entries(batchUuidInputs)) uuidInputs[source] += count
                for (const [source, count] of Object.entries(batchIdentityInputs)) identityInputs[source] += count
                originalUuid ??= response.object[0]?.uuid
                acknowledgedRecords += response.object.length
                return { count: response.object.length, pendingIndexCount: runtime.pendingIndexCount,
                    pendingPersistenceCount: runtime.pendingPersistenceCount }
            })
            return send(message, value)
        }
        if (message.type === 'operationStatus') {
            return send(message, createOperations.status(message.operationId))
        }
        if (message.type === 'crud') {
            if (message.request.organization_id !== organizationId)
                throw new Error(`Worker ${workerId} does not own organization ${message.request.organization_id}`)
            let uuidInput, objectIdInput
            if (message.request.method === 'object.create') {
                if (idMode === 'generated') {
                    delete message.request.object.uuid
                    delete message.request.object._id
                }
                uuidInput = message.request.object.uuid == null ? 'generated' : 'supplied'
                objectIdInput = message.request.object._id == null ? 'objectIdGenerated' : 'objectIdSupplied'
                if (idMode === 'generated' && (message.request.object.uuid !== undefined || message.request.object._id !== undefined))
                    throw new Error('Generated-ID benchmark requests must omit uuid and _id')
            }
            const response = await sendEnvelope(message.request)
            if (!response.success) throw new Error(response.error?.join('; ') || `${message.request.method} failed`)
            if (uuidInput) uuidInputs[uuidInput]++
            if (uuidInput) identityInputs[uuidInput === 'generated' ? 'uuidGenerated' : 'uuidSupplied']++
            if (objectIdInput) identityInputs[objectIdInput]++
            if (uuidInput === 'generated' && (!response.object?.[0]?.uuid || !response.object?.[0]?._id))
                throw new Error('DB did not generate both UUID and _id for the created object')
            if (message.request.method === 'object.create') sampleUuid ??= response.object[0]?.uuid
            return send(message, { count: response.object?.length ?? 0, uuid: response.object?.[0]?.uuid,
                pendingIndexCount: runtime.pendingIndexCount, pendingPersistenceCount: runtime.pendingPersistenceCount })
        }
        if (message.type === 'drainIndex') {
            const pendingBefore = runtime.pendingIndexCount
            const started = performance.now()
            await waitForIndex(runtime, { timeoutMs: Number(process.env.BENCH_INDEX_TIMEOUT_MS ?? 1200000), progressMs: 0 })
            return send(message, { ...snapshot(), pendingBefore, drainMs: performance.now() - started })
        }
        if (message.type === 'drainPersistence') {
            const pendingBefore = runtime.pendingPersistenceCount
            const started = performance.now()
            await waitForIdle(runtime, { timeoutMs: Number(process.env.BENCH_PERSISTENCE_DRAIN_TIMEOUT_MS ?? 3600000) })
            await adapter?.idle?.() // Include already-logged leaf materialization, which no longer pins DB memory.
            return send(message, { ...snapshot(), pendingBefore, drainMs: performance.now() - started })
        }
        if (message.type === 'snapshot') return send(message, snapshot(message.queueDetails !== false))
        if (message.type === 'finishWithoutDiskDrain') {
            clearInterval(telemetry)
            clearInterval(resources)
            send(message, snapshot())
            setImmediate(() => process.exit(0))
            return
        }
        if (message.type === 'validate') {
            const original = await sendEnvelope({ ...message.root, method: 'object.read', object: { uuid: originalUuid } })
            if (!original.success || original.object.length !== 1 || original.object[0].organization_id !== organizationId)
                throw new Error('Worker-local UUID read failed')
            const indexed = await sendEnvelope({ ...message.root, method: 'object.read', filter: { query: { group: 'group-3' }, limit: 100 } })
            const expected = Math.min(100, Math.floor((recordCount + 6) / 10))
            if (!indexed.success || indexed.object.length !== expected ||
                indexed.object.some(record => record.organization_id !== organizationId || record.group !== 'group-3'))
                throw new Error('Worker-local indexed read failed')
            const sample = await sendEnvelope({ ...message.root, method: 'object.read', object: { uuid: sampleUuid } })
            const shouldExist = message.deleted !== true
            if (!sample.success || sample.object.length !== (shouldExist ? 1 : 0) ||
                shouldExist && sample.object[0].revision !== 1)
                throw new Error('CRUD sample lifecycle validation failed')
            return send(message, { ...snapshot(), uuidRead: true, indexedRead: true, crudSample: true })
        }
        if (message.type === 'close') {
            clearInterval(telemetry)
            clearInterval(resources)
            await runtime.close()
            await adapter?.idle?.()
            if (!configuredPersistenceRoot) await removeFixture(persistenceDirectory)
            closed = true
            send(message, { closed: true })
            process.disconnect()
            return
        }
        throw new Error(`Unknown affinity benchmark command: ${message.type}`)
    } catch (error) { fail(message, error) }
})

process.on('uncaughtExceptionMonitor', error => process.send?.({ event: 'fatal', error: {
    type: 'uncaughtException', name: error.name, message: error.message, stack: error.stack,
    timestamp: new Date().toISOString(), memory: process.memoryUsage()
} }))

process.on('disconnect', async () => {
    clearInterval(telemetry)
    clearInterval(resources)
    if (!closed) await runtime.close().catch(() => {})
    process.exit(0)
})
