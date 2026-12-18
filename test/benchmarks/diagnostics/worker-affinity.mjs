import { removeFixture } from '../shared/remove-fixture.mjs'
import assert from 'node:assert/strict'
import { fork, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { availableParallelism, cpus, totalmem } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { benchmarkUuid, createBenchmarkRecord } from '../../fixtures/lifecycle.mjs'
import { benchmarkOrganizationId } from '../../fixtures/organizations.mjs'
import { nodeMemory } from '../shared/node-memory.mjs'
import { writeAccounting, storageTables } from '../shared/storage-report.mjs'
import { classifyOperationStatus, classifyWorkerExit, isCapacitySignal, makeRequestTimeoutError } from '../../../test-support/benchmark-outcomes.mjs'

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const workerScript = fileURLToPath(new URL('../../../test-support/worker-affinity-db.mjs', import.meta.url))
const readOption = (name, environment, fallback) => {
    const flag = process.argv.find(argument => argument.startsWith(`--${name}=`))
    const value = flag?.slice(name.length + 3) ?? process.env[environment] ?? fallback
    return value === undefined ? undefined : Number(value)
}
const totalRecords = readOption('total-records', 'BENCH_TOTAL_RECORDS', 1_000_000)
const workerCount = readOption('workers', 'BENCH_WORKERS', availableParallelism())
const batchSize = readOption('batch-size', 'BENCH_BATCH_SIZE', 1000)
const perWorkerConcurrency = readOption('per-worker-concurrency', 'BENCH_PER_WORKER_CONCURRENCY', 1)
const argumentValue = name => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3)
const configuredOrganizationIds = argumentValue('organization-ids') ?? process.env.BENCH_ORGANIZATION_IDS
const configuredArrayName = argumentValue('array') ?? process.env.BENCH_ARRAY_NAME ?? 'records'
const configPath = argumentValue('config-path') ?? process.env.BENCH_CONFIG_PATH
let bootstrapConfig
if (configPath) {
    const configModule = await import(`${pathToFileURL(resolve(configPath)).href}?benchmark=${Date.now()}`)
    const source = configModule.default ?? configModule.config ?? configModule
    bootstrapConfig = { organizationId: source.uuid ?? source.organizationId,
        path: source.db?.path, seeds: source.db?.seeds }
    if (!bootstrapConfig.organizationId || !bootstrapConfig.path || !bootstrapConfig.seeds)
        throw Error('--config-path must export uuid/organizationId and db.path and db.seeds')
}
const idMode = process.argv.find(value => value.startsWith('--id-mode='))?.slice(10) ?? process.env.BENCH_ID_MODE ?? 'generated'
if (!['supplied', 'generated'].includes(idMode)) throw Error('--id-mode must be supplied or generated')
const createRecord = (...args) => createBenchmarkRecord(...args, { includeIdentity: idMode !== 'generated' })
const persistenceMode = process.env.BENCH_PERSISTENCE ?? 'local'
const configuredPersistenceRoot = process.env.BENCH_PERSISTENCE_ROOT ? resolve(process.env.BENCH_PERSISTENCE_ROOT) : undefined
const heapMb = readOption('worker-heap-mb', 'BENCH_WORKER_HEAP_MB', undefined)
const rejectAtPercent = readOption('memory-reject-at', 'BENCH_MEMORY_REJECT_AT', 80)
const resumeAtPercent = readOption('memory-resume-at', 'BENCH_MEMORY_RESUME_AT', 75)
const harvestStartAt = readOption('harvest-start-at', 'BENCH_HARVEST_START_AT', 75)
const harvestStopAt = readOption('harvest-stop-at', 'BENCH_HARVEST_STOP_AT', 50)
const retryIntervalMs = 3000
const requestTimeoutMs = readOption('request-timeout-ms', 'BENCH_REQUEST_TIMEOUT_MS', 0)
const observationTimeoutMs = readOption('observation-timeout-ms', 'BENCH_OBSERVATION_TIMEOUT_MS', 0)
const noProgressTimeoutMs = readOption('no-progress-timeout-ms', 'BENCH_NO_PROGRESS_TIMEOUT_MS', 0)
const heartbeatTimeoutMs = readOption('heartbeat-timeout-ms', 'BENCH_HEARTBEAT_TIMEOUT_MS', 0)
const indexTimeoutMs = readOption('index-timeout-ms', 'BENCH_INDEX_TIMEOUT_MS', 0)
const waitForPersistenceDrain = process.argv.includes('--wait-for-persistence-drain') || process.env.BENCH_WAIT_FOR_PERSISTENCE_DRAIN === '1'
if (!Number.isSafeInteger(totalRecords) || totalRecords < 1) throw Error('--total-records must be a positive integer')
if (!Number.isSafeInteger(workerCount) || workerCount < 1 || workerCount > availableParallelism())
    throw Error(`--workers must be between 1 and availableParallelism() (${availableParallelism()})`)
if (workerCount > totalRecords) throw Error('There must be at least one record per worker')
if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw Error('--batch-size must be a positive integer')
if (!Number.isSafeInteger(perWorkerConcurrency) || perWorkerConcurrency < 1) throw Error('--per-worker-concurrency must be a positive integer')
if (!Number.isFinite(harvestStartAt) || !Number.isFinite(harvestStopAt) || harvestStopAt < 0 || harvestStartAt > 100 || harvestStopAt >= harvestStartAt)
    throw Error('harvesting thresholds require 0 <= --harvest-stop-at < --harvest-start-at <= 100')
if (!Number.isFinite(rejectAtPercent) || !Number.isFinite(resumeAtPercent) || resumeAtPercent < 0 || resumeAtPercent >= rejectAtPercent || rejectAtPercent > 100)
    throw Error('memory thresholds require 0 <= --memory-resume-at < --memory-reject-at <= 100')
if (!['local', 'noop', 'disabled'].includes(persistenceMode)) throw Error('BENCH_PERSISTENCE must be local, noop or disabled')
if (heapMb !== undefined && (!Number.isSafeInteger(heapMb) || heapMb < 512))
    throw Error('--worker-heap-mb must be an integer of at least 512')
for (const [name, value, allowZero] of [['--request-timeout-ms', requestTimeoutMs, true],
    ['--observation-timeout-ms', observationTimeoutMs, true], ['--no-progress-timeout-ms', noProgressTimeoutMs, true],
    ['--heartbeat-timeout-ms', heartbeatTimeoutMs, true], ['--index-timeout-ms', indexTimeoutMs, true]])
    if (!Number.isSafeInteger(value) || value < (allowZero ? 0 : 1)) throw Error(`${name} must be an integer ${allowZero ? 'of at least 0' : 'greater than 0'}`)

const crudOperations = readOption('crud-operations', 'BENCH_CRUD_OPERATIONS', 10_000)
if (!Number.isSafeInteger(crudOperations) || crudOperations < 0) throw Error('--crud-operations must be a non-negative integer')
const baseRecordsPerWorker = Math.floor(totalRecords / workerCount)
const remainder = totalRecords % workerCount
const organizationIds = configuredOrganizationIds
    ? configuredOrganizationIds.split(',').map(value => value.trim())
    : Array.from({ length: workerCount }, (_, offset) => benchmarkOrganizationId(offset))
if (organizationIds.length !== workerCount || organizationIds.some(value => !value) || new Set(organizationIds).size !== organizationIds.length)
    throw Error('--organization-ids must provide one unique, non-empty organization UUID per worker')
const assignments = Array.from({ length: workerCount }, (_, offset) => ({
    workerId: offset + 1,
    organizationId: organizationIds[offset],
    records: baseRecordsPerWorker + (offset < remainder ? 1 : 0)
}))
const maxCrudOperations = Math.min(...assignments.map(assignment => assignment.records))
if (crudOperations > maxCrudOperations)
    throw Error(`--crud-operations must not exceed the smallest worker record count (${maxCrudOperations})`)

const runId = new Date().toISOString().replaceAll(':', '-')
const output = resolve(process.env.BENCH_OUTPUT_DIR ??
    `test/benchmarks/providers/cocreatedb/results/worker-affinity-${totalRecords}-${workerCount}x-${runId}`)
await mkdir(output, { recursive: true })
const result = {
    status: 'running', startedAt: new Date().toISOString(), totalRecords, workerCount, arrayName: configuredArrayName,
    bootstrapOrganizationId: bootstrapConfig?.organizationId,
    organizationIdsSource: configuredOrganizationIds ? 'explicit --organization-ids or BENCH_ORGANIZATION_IDS' : 'stable test organization IDs; deterministic fallback for workers beyond the fixed fixture list',
    organizationCount: workerCount, batchSize, idMode, perWorkerConcurrency,
    harvestThresholds: { enabled: true, startAt: harvestStartAt, stopAt: harvestStopAt },
    memoryAdmissionPolicy: { rejectAtPercent, resumeAtPercent },
    uuidSource: idMode === 'generated' ? 'fixture omits uuid before IPC; DB generates UUID while _id remains application data' : 'fixture supplies deterministic uuid and _id application data',
    resourceSampling: 'one-second heartbeat/resource samples and periodic phase checkpoints; queue totals are O(primary-count), queue detail scans only on explicit snapshots',
    timeouts: { requestTimeoutMs, retryIntervalMs, observationTimeoutMs, noProgressTimeoutMs, heartbeatTimeoutMs, indexTimeoutMs },
    capacityRetryPolicy: { fixedDelayMs: retryIntervalMs, maximumDelayMs: retryIntervalMs,
        multiplier: 1, jitter: 'none', resumeBelowPercent: null },
    persistenceDrain: { requested: waitForPersistenceDrain, completed: false },
    crudOperationsPerOrganization: crudOperations,
    capacity: { signals: 0, retries: 0, recoveredOperations: 0, debounceMs: 0, episodes: [], outcomes: { successful: 0, capacitySignals: 0,
        retryAttempts: 0, successfulRecoveries: 0, requestTimeoutsVerified: 0, requestTimeoutsUnknownOutcome: 0,
        workerUnresponsive: 0, workerCrashes: 0, unrecoverableFailures: 0 } },
    capacityRetries: { attempts: 0, totalDelayMs: 0, events: [] },
    workerEvents: [], resourceTimeline: [],
    processModel: 'one DB instance and one organization per worker process; benchmark driver has no DB; organization affinity is pinned for the run',
    persistenceRoot: configuredPersistenceRoot ?? 'system temporary directory',
    persistence: persistenceMode === 'local' ? 'CoCreateDB local persistence enabled' :
        persistenceMode === 'noop' ? 'no-op adapter; no physical persistence I/O' : 'disabled; no local index tier',
    node: process.version,
    host: { architecture: process.arch, logicalCpus: cpus().length, availableParallelism: availableParallelism(), totalMemoryBytes: totalmem() },
    assignments,
    workers: [],
    operations: { sampleCrud: {}, attemptedBatches: 0, successfulBatches: 0,
        activeRequestMs: 0, effectiveWallMs: 0, capacityDebounceMs: 0 }
}
let interrupted = false
let observationLimitReached = false
let resolveInterrupt
const interruptPromise = new Promise(resolve => { resolveInterrupt = resolve })
const onInterrupt = () => { interrupted = true; resolveInterrupt() }
process.once('SIGINT', onInterrupt)
class BenchmarkInterrupted extends Error { constructor() { super('Benchmark stopped by SIGINT'); this.name = 'BenchmarkInterrupted' } }
class BenchmarkIncomplete extends Error { constructor(message) { super(message); this.name = 'BenchmarkIncomplete' } }
const awaitOrInterrupt = promise => Promise.race([promise, interruptPromise.then(() => {
    if (observationLimitReached) throw new BenchmarkIncomplete('Observation limit reached; recovery state saved in the latest checkpoint')
    throw new BenchmarkInterrupted()
})])
const sleepRetryDelay = () => awaitOrInterrupt(new Promise(resolve => setTimeout(resolve, retryIntervalMs)))

const percentile = (samples, fraction) => {
    if (!samples.length) return null
    const sorted = [...samples].sort((a, b) => a - b)
    return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)]
}
const latencyStats = samples => {
    const totalMs = samples.reduce((total, value) => total + value, 0)
    return { count: samples.length, totalMs, averageMs: samples.length ? totalMs / samples.length : null,
        minMs: samples.length ? samples.reduce((min, value) => Math.min(min, value), Infinity) : null,
        maxMs: samples.length ? samples.reduce((max, value) => Math.max(max, value), -Infinity) : null,
        p50Ms: percentile(samples, 0.50), p95Ms: percentile(samples, 0.95), p99Ms: percentile(samples, 0.99) }
}
const average = (rows, key) => rows.length ? rows.reduce((sum, row) => sum + (row[key] ?? 0), 0) / rows.length : null
const maximum = (rows, key) => rows.length ? Math.max(...rows.map(row => row[key] ?? 0)) : null
function readCpuTicks() {
    try {
        const values = readFileSync('/proc/stat', 'utf8').split('\n', 1)[0].trim().split(/\s+/).slice(1, 9).map(Number)
        const [user = 0, nice = 0, system = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] = values
        return { total: user + nice + system + idle + iowait + irq + softirq + steal,
            busy: user + nice + system + irq + softirq + steal, iowait }
    } catch { return undefined }
}
const cpuSamples = []
const hostMemorySamples = []
let previousCpu, previousCpuAt, cpuTimer
const sampleCpu = () => {
    const current = readCpuTicks()
    if (!current || !previousCpu) { previousCpu = current; previousCpuAt = performance.now(); return }
    const totalTicks = current.total - previousCpu.total
    const busyTicks = current.busy - previousCpu.busy
    const iowaitTicks = current.iowait - previousCpu.iowait
    cpuSamples.push({ elapsedMs: performance.now() - workloadStartedAt,
        busyPercent: totalTicks > 0 ? busyTicks * 100 / totalTicks : null,
        iowaitPercent: totalTicks > 0 ? iowaitTicks * 100 / totalTicks : null })
    hostMemorySamples.push({ elapsedMs: performance.now() - workloadStartedAt, ...nodeMemory() })
    previousCpu = current
    previousCpuAt = performance.now()
}

const currentWorkerMemory = new Map()
const workerPeakMemory = new Map()
let workloadStartedAt = performance.now()
const resourceValue = message => {
    const requests = message.persistenceRequests ?? {}
    const files = Object.values(message.filesystem ?? {}).reduce((sum, value) => sum + (value.completedCalls ?? 0), 0)
    return { persistenceCompleted: requests.fulfilledRequests ?? 0, filesystemCompletedCalls: files,
        pendingIndexCount: message.pendingIndexCount ?? 0, pendingPersistenceCount: message.pendingPersistenceCount ?? 0,
        acknowledgedRecords: message.acknowledgedRecords ?? 0 }
}
const observeWorker = (worker, message, source = 'resource') => {
    const now = Date.now(), value = resourceValue(message), previous = worker.lastResourceValue
    worker.lastHeartbeatAt = now
    worker.lastSnapshot = message
    if (worker.capacityEpisode && worker.capacityEpisode.capacityResumeBelowPercent !== null &&
        message.dbMemory?.nodeUsedPercent <= worker.capacityEpisode.capacityResumeBelowPercent &&
        message.dbMemory?.rejecting !== true && !worker.capacityEpisode.capacityAvailableAt) {
        worker.capacityEpisode.capacityAvailableAt = new Date(now).toISOString()
        worker.capacityEpisode.capacityClearDurationMs = now - Date.parse(worker.capacityEpisode.startedAt)
    }
    if (!previous || value.persistenceCompleted > previous.persistenceCompleted || value.filesystemCompletedCalls > previous.filesystemCompletedCalls ||
        value.acknowledgedRecords > previous.acknowledgedRecords || value.pendingIndexCount < previous.pendingIndexCount ||
        value.pendingPersistenceCount < previous.pendingPersistenceCount)
        worker.lastProgressAt = now
    if (!previous || value.persistenceCompleted > previous.persistenceCompleted || value.filesystemCompletedCalls > previous.filesystemCompletedCalls)
        worker.lastPersistenceProgressAt = now
    if (value.acknowledgedRecords > (previous?.acknowledgedRecords ?? 0)) worker.lastSuccessfulOperationAt = now
    worker.lastResourceValue = value
    if (message.memory) updateWorkerMemory(message)
    const filesystem = message.filesystem ?? {}
    const completedWriteCalls = Object.entries(filesystem).filter(([key]) => key.endsWith('.writeFile'))
        .reduce((sum, [, stats]) => sum + (stats.completedCalls ?? 0), 0)
    const completedWriteBytes = Object.values(filesystem).reduce((sum, stats) => sum + (stats.payloadBytesCompleted ?? 0), 0)
    const previousCounters = worker.lastTimelineCounters
    const intervalMs = previousCounters ? now - previousCounters.at : null
    const persistenceCompletedDelta = Math.max(0, value.persistenceCompleted - (previousCounters?.persistenceCompleted ?? 0))
    const filesystemWriteCallsCompletedDelta = Math.max(0, completedWriteCalls - (previousCounters?.completedWriteCalls ?? 0))
    const filesystemPayloadBytesCompletedDelta = Math.max(0, completedWriteBytes - (previousCounters?.completedWriteBytes ?? 0))
    const acknowledgedRecordsDelta = Math.max(0, value.acknowledgedRecords - (previousCounters?.acknowledgedRecords ?? 0))
    worker.lastTimelineCounters = { at: now, persistenceCompleted: value.persistenceCompleted,
        completedWriteCalls, completedWriteBytes, acknowledgedRecords: value.acknowledgedRecords }
    result.resourceTimeline.push({ timestamp: new Date(now).toISOString(), elapsedMs: Math.max(0, performance.now() - workloadStartedAt),
        phase: currentPhase, source, workerId: worker.workerId, organizationId: worker.organizationId,
        acknowledgedRecords: value.acknowledgedRecords, pendingIndexCount: value.pendingIndexCount,
        pendingPersistenceCount: value.pendingPersistenceCount, persistenceCompleted: value.persistenceCompleted,
        filesystemCompletedCalls: value.filesystemCompletedCalls,
        filesystemWriteCallsCompleted: completedWriteCalls, filesystemPayloadBytesCompleted: completedWriteBytes,
        intervalMs, intervalStartAt: previousCounters ? new Date(previousCounters.at).toISOString() : null,
        persistenceCompletedDelta, filesystemWriteCallsCompletedDelta, filesystemPayloadBytesCompletedDelta,
        acknowledgedRecordsDelta,
        capacityRecovery: Boolean(worker.capacityEpisode),
        memoryUsedPercent: message.dbMemory?.nodeUsedPercent, hostUsedPercent: message.dbMemory?.hostUsedPercent,
        availableMemoryAtDatabaseStartBytes: message.dbMemory?.availableMemory, peakRssBytes: message.peakRssBytes,
        harvestActive: message.dbMemory?.harvesting, harvestAtPercent: worker.readyMessage?.memoryPolicy?.harvest?.startAt,
        capacityRejectAtPercent: worker.readyMessage?.memoryPolicy?.capacity?.rejectAt,
        capacityResumeAtPercent: worker.readyMessage?.memoryPolicy?.capacity?.resumeAt,
        rejectionActive: message.dbMemory?.rejecting,
        harvestCycles: message.dbMemory?.harvestCycles })
}
const updateWorkerMemory = message => {
    const memory = message.memory
    if (!memory || !Number.isInteger(message.workerId)) return
    const rssBytes = memory.rss
    currentWorkerMemory.set(message.workerId, rssBytes)
    workerPeakMemory.set(message.workerId, Math.max(workerPeakMemory.get(message.workerId) ?? 0,
        message.peakRssBytes ?? rssBytes))
    result.memory ??= { aggregatePeakObservedRssBytes: 0, workers: {} }
    const aggregateRss = [...currentWorkerMemory.values()].reduce((sum, value) => sum + value, 0)
    result.memory.aggregatePeakObservedRssBytes = Math.max(result.memory.aggregatePeakObservedRssBytes, aggregateRss)
    result.memory.workers[message.workerId] = { currentRssBytes: rssBytes,
        peakRssBytes: workerPeakMemory.get(message.workerId), heapUsedBytes: memory.heapUsed }
}

function startWorker(assignment) {
    const child = fork(workerScript, [], {
        cwd: repoRoot,
        env: { ...process.env,
            ...(heapMb === undefined ? {} : { NODE_OPTIONS: `--max-old-space-size=${heapMb}` }),
            BENCH_ID_MODE: idMode,
            BENCH_WORKER_ID: String(assignment.workerId),
            BENCH_ORGANIZATION_ID: assignment.organizationId,
            BENCH_PLATFORM_ORGANIZATION_ID: bootstrapConfig?.organizationId ?? '',
            BENCH_SEEDS_JSON: bootstrapConfig ? JSON.stringify(bootstrapConfig.seeds) : '',
            BENCH_ARRAY_NAME: configuredArrayName,
            BENCH_RECORDS_PER_WORKER: String(assignment.records),
            BENCH_PERSISTENCE: persistenceMode,
            BENCH_MEMORY_REJECT_AT: String(rejectAtPercent),
            BENCH_MEMORY_RESUME_AT: String(resumeAtPercent),
            BENCH_HARVEST_START_AT: String(harvestStartAt),
            BENCH_HARVEST_STOP_AT: String(harvestStopAt),
            BENCH_HEARTBEAT_INTERVAL_MS: String(heartbeatTimeoutMs ? Math.min(1000, heartbeatTimeoutMs / 3) : 1000),
            BENCH_INDEX_TIMEOUT_MS: String(indexTimeoutMs),
            BENCH_PERSISTENCE_DRAIN_TIMEOUT_MS: String(Math.max(requestTimeoutMs, indexTimeoutMs))
        },
        execArgv: [], serialization: 'advanced', stdio: ['ignore', 'ignore', 'inherit', 'ipc']
    })
    let requestNumber = 0
    let readyResolve, readyReject
    const ready = new Promise((resolveReady, rejectReady) => { readyResolve = resolveReady; readyReject = rejectReady })
    const pending = new Map()
    const now = Date.now()
    const worker = { ...assignment, child, ready, rpc: undefined, lastHeartbeatAt: now,
        lastProgressAt: now, lastPersistenceProgressAt: now, lastSuccessfulOperationAt: now,
        pendingRpcTypes: new Map(), expectedExit: false, stderrTail: '' }
    const rejectPending = error => {
        for (const operation of pending.values()) { clearTimeout(operation.timer); operation.reject(error) }
        pending.clear()
    }
    child.on('message', message => {
        if (message.event === 'ready') {
            worker.pid = message.pid
            worker.persistenceDirectory = message.persistenceDirectory
            worker.temporaryPersistence = message.temporaryPersistence
            worker.readyMessage = message
            observeWorker(worker, { ...message, workerId: assignment.workerId, peakRssBytes: message.memory?.rss }, 'ready')
            readyResolve(message)
            return
        }
        if (message.event === 'resource') { observeWorker(worker, message); return }
        if (message.event === 'fatal') {
            worker.fatalErrors ??= []
            worker.fatalErrors.push({ timestamp: new Date().toISOString(), ...message.error })
            result.workerEvents.push({ type: 'worker-fatal', workerId: worker.workerId, organizationId: worker.organizationId, ...message.error })
            return
        }
        const operation = pending.get(message.requestId)
        if (!operation) return
        pending.delete(message.requestId)
        clearTimeout(operation.timer)
        if (message.ok) {
            // Mutation acknowledgements contain queue counts but no cumulative
            // resource counters. Do not turn those partial replies into zeroed
            // samples; snapshots carry the complete metric set.
            if (message.value?.persistenceRequests && message.value?.dbMemory && message.value?.memory)
                observeWorker(worker, message.value, 'rpc')
            worker.pendingRpcTypes.delete(operation.requestType)
            operation.resolve(message.value)
        } else {
            worker.pendingRpcTypes.delete(operation.requestType)
            operation.reject(Object.assign(new Error(message.error?.message ?? 'Worker request failed'), {
            workerId: assignment.workerId, stack: message.error?.stack, code: message.error?.code,
            retryable: message.error?.retryable, capacity: message.error?.capacity, operationId: message.error?.operationId
        }))
        }
    })
    child.on('error', error => { readyReject(error); rejectPending(error) })
    child.on('exit', (code, signal) => {
        const classification = classifyWorkerExit({ code, signal, expected: worker.expectedExit })
        worker.exit = { timestamp: new Date().toISOString(), code, signal, expected: worker.expectedExit, classification,
            fatalErrors: worker.fatalErrors ?? [], stderrTail: worker.stderrTail }
        result.workerEvents.push({ type: classification, workerId: worker.workerId,
            organizationId: worker.organizationId, ...worker.exit })
        if (classification === 'process-crash' || classification === 'terminated-by-signal' || classification === 'unexpected-clean-exit')
            result.capacity.outcomes.workerCrashes++
        const error = new Error(`Worker ${assignment.workerId} exited (${code ?? signal})`)
        readyReject(error)
        rejectPending(error)
    })
    worker.rpc = (type, payload = {}, options = {}) => new Promise((resolveRpc, rejectRpc) => {
        const requestId = `${assignment.workerId}:${++requestNumber}`
        const timeoutMs = options.timeoutMs ?? (type === 'drainIndex' || type === 'drainPersistence' ? (indexTimeoutMs ? indexTimeoutMs + 30000 : 0) : requestTimeoutMs)
        const timer = timeoutMs > 0 ? setTimeout(() => {
            pending.delete(requestId)
            worker.pendingRpcTypes.delete(type)
            rejectRpc(makeRequestTimeoutError({ workerId: assignment.workerId, requestType: type,
                operationId: payload.operationId, timeoutMs }))
        }, timeoutMs) : undefined
        worker.pendingRpcTypes.set(type, requestId)
        pending.set(requestId, { resolve: resolveRpc, reject: rejectRpc, timer, requestType: type })
        child.send({ requestId, type, ...payload }, error => {
            if (!error) return
            const operation = pending.get(requestId)
            if (!operation) return
            pending.delete(requestId)
            clearTimeout(timer)
            rejectRpc(Object.assign(error, { code: error.code ?? 'IPC_SEND_FAILED', workerId: assignment.workerId, requestType: type }))
        })
    })
    return worker
}

const workers = assignments.map(startWorker)
const terminateWorkers = async () => {
    await Promise.all(workers.map(async worker => {
        if (worker.child.exitCode !== null || worker.child.signalCode !== null) return
        if (result.status === 'failed' || result.status === 'incomplete' || result.status === 'stopped') {
            worker.expectedExit = true
            worker.child.kill('SIGTERM')
            await Promise.race([new Promise(resolveExit => worker.child.once('exit', resolveExit)),
                new Promise(resolveTimeout => setTimeout(() => { worker.child.kill('SIGKILL'); resolveTimeout() }, 5000))])
            if (worker.persistenceDirectory && worker.temporaryPersistence)
                await removeFixture(worker.persistenceDirectory).catch(() => {})
            return
        }
        try {
            if (result.status === 'passed' || result.status === 'stopped' || result.status === 'incomplete') {
                worker.expectedExit = true
                await worker.rpc('finishWithoutDiskDrain')
            }
            else await worker.rpc('close')
        } catch { worker.child.kill('SIGTERM') }
        if (worker.child.exitCode === null && worker.child.signalCode === null) {
            await Promise.race([
                new Promise(resolveExit => worker.child.once('exit', resolveExit)),
                new Promise(resolveTimeout => setTimeout(() => { worker.child.kill('SIGKILL'); resolveTimeout() }, 5000))
            ])
        }
        if (worker.persistenceDirectory && worker.temporaryPersistence)
            await removeFixture(worker.persistenceDirectory).catch(() => {})
    }))
}
const sourceHash = createHash('sha256')
for (const file of ['src/server/index.js', 'src/server/configuration.js', 'src/server/context.js', 'src/server/trees/index.js', 'src/server/persistence/index.js', 'src/server/trees/tree/index.js', 'src/server/trees/manager.js', 'src/server/trees/tree/execute.js', 'src/server/trees/tree/leaves.js', 'src/server/trees/tree/branches.js', 'test-support/worker-affinity-db.mjs', 'test/benchmarks/diagnostics/worker-affinity.mjs', 'test/benchmarks/shared/remove-fixture.mjs'])
    sourceHash.update(readFileSync(resolve(repoRoot, file)))
const runContext = {
    sourceFingerprint: sourceHash.digest('hex'), idMode, persistenceMode, workerHeapMb: heapMb ?? null,
    workerNodeOptions: heapMb === undefined ? process.env.NODE_OPTIONS ?? null : `--max-old-space-size=${heapMb}`,
    uvThreadpoolSize: Number(process.env.UV_THREADPOOL_SIZE ?? 4), checkpointIntervalMs: Number(process.env.BENCH_CHECKPOINT_MS ?? 5000),
    persistenceRoot: configuredPersistenceRoot ?? 'system temporary directory',
    capturedAt: new Date().toISOString(),
    branch: process.env.BENCH_SOURCE_COMMIT ? 'archived-dev' : execFileSync('git', ['branch', '--show-current'], { cwd: repoRoot, encoding: 'utf8' }).trim(),
    baseCommit: process.env.BENCH_SOURCE_COMMIT ?? execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim(),
    dirty: process.env.BENCH_SOURCE_COMMIT ? false : execFileSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8' }).trim().length > 0,
    command: `node test/benchmarks/diagnostics/worker-affinity.mjs --workers=${workerCount} --total-records=${totalRecords} --crud-operations=${crudOperations} --per-worker-concurrency=${perWorkerConcurrency} --harvest-start-at=${harvestStartAt} --harvest-stop-at=${harvestStopAt}`,
    timeouts: { requestTimeoutMs, retryIntervalMs, observationTimeoutMs, noProgressTimeoutMs, heartbeatTimeoutMs, indexTimeoutMs },
    capacityRetryPolicy: { fixedDelayMs: retryIntervalMs, maximumDelayMs: retryIntervalMs,
        multiplier: 1, jitter: 'none' },
    orchestration: 'parent is a load generator only and does not initialize DB; each child initializes its own local DB and owns one organization'
}

let cpuHostStart, cpuTimerStarted = false, bulkStartAt, bulkEndAt
let currentPhase = 'worker-initialization'
let writeCheckpoint
let checkpointTimer
let watchdogTimer, observationTimer
let checkpointChain = Promise.resolve()

const sumPersistenceRequests = rows => rows.reduce((sum, row) => {
    const requests = row.persistenceRequests ?? {}
    sum.queueBreakdownMeasured &&= requests.queueBreakdownMeasured !== false
    for (const key of ['leafExistenceChecks', 'leafExistenceWaitMs', 'submittedRequests', 'fulfilledRequests', 'failedRequests', 'outstandingRequests', 'submittedWriteBytes'])
        sum[key] += requests[key] ?? 0
    sum.maxLeafExistenceWaitMs = Math.max(sum.maxLeafExistenceWaitMs, requests.maxLeafExistenceWaitMs ?? 0)
    for (const key of ['submittedRequestsByKind', 'submittedWriteBytesByKind', 'outstandingRequestsByKind', 'supersededRequestsByKind', 'cancelledRequestsByKind', 'failures'])
        for (const [kind, value] of Object.entries(requests[key] ?? {})) sum[key][kind] = (sum[key][kind] ?? 0) + value
    return sum
}, { queueBreakdownMeasured: true, leafExistenceChecks: 0, leafExistenceWaitMs: 0, maxLeafExistenceWaitMs: 0, submittedRequests: 0, fulfilledRequests: 0, failedRequests: 0, outstandingRequests: 0, submittedWriteBytes: 0,
    submittedRequestsByKind: {}, submittedWriteBytesByKind: {}, outstandingRequestsByKind: {}, supersededRequestsByKind: {}, cancelledRequestsByKind: {}, failures: {} })
const sumFilesystem = rows => rows.reduce((sum, row) => {
    for (const [key, stats] of Object.entries(row.filesystem ?? {})) {
        const total = sum[key] ??= { startedCalls: 0, payloadBytesStarted: 0, payloadBytesCompleted: 0, completedCalls: 0, failedCalls: 0 }
        for (const metric of Object.keys(total)) total[metric] += stats[metric] ?? 0
    }
    return sum
}, {})
const rateFromTimeline = samples => {
    const relevant = samples.filter(sample => sample.intervalMs > 0)
    const elapsedMs = intervalUnionMs(relevant.map(sample => [Date.parse(sample.intervalStartAt), Date.parse(sample.timestamp)]))
    const sampledWorkerMs = relevant.reduce((sum, sample) => sum + sample.intervalMs, 0)
    const completedOperations = relevant.reduce((sum, sample) => sum + sample.persistenceCompletedDelta, 0)
    const completedFilesystemWrites = relevant.reduce((sum, sample) => sum + sample.filesystemWriteCallsCompletedDelta, 0)
    const completedFilesystemPayloadBytes = relevant.reduce((sum, sample) => sum + sample.filesystemPayloadBytesCompletedDelta, 0)
    const acknowledgedRecords = relevant.reduce((sum, sample) => sum + sample.acknowledgedRecordsDelta, 0)
    return { completedOperations, completedFilesystemWrites, completedFilesystemPayloadBytes,
        sampledWallSeconds: elapsedMs / 1000, sampledWorkerSeconds: sampledWorkerMs / 1000,
        acknowledgedRecords, acknowledgedRecordsPerSecond: elapsedMs ? acknowledgedRecords * 1000 / elapsedMs : null,
        operationsPerSecond: elapsedMs ? completedOperations * 1000 / elapsedMs : null,
        filesystemWritesPerSecond: elapsedMs ? completedFilesystemWrites * 1000 / elapsedMs : null,
        payloadBytesPerSecond: elapsedMs ? completedFilesystemPayloadBytes * 1000 / elapsedMs : null }
}
const intervalUnionMs = intervals => {
    const sorted = intervals.filter(([start, end]) => end > start).sort((a, b) => a[0] - b[0])
    let total = 0, start, end
    for (const [nextStart, nextEnd] of sorted) {
        if (start === undefined) { start = nextStart; end = nextEnd; continue }
        if (nextStart > end) { total += end - start; start = nextStart; end = nextEnd }
        else end = Math.max(end, nextEnd)
    }
    return start === undefined ? 0 : total + end - start
}


writeCheckpoint = label => {
    const task = checkpointChain.then(async () => {
    const snapshots = await Promise.all(workers.map(worker => worker.rpc('snapshot', { queueDetails: false })))
    const pendingIndexCount = snapshots.reduce((sum, row) => sum + row.pendingIndexCount, 0)
    const pendingPersistenceCount = snapshots.reduce((sum, row) => sum + row.pendingPersistenceCount, 0)
    const checkpoint = { label, phase: currentPhase, capturedAt: new Date().toISOString(),
        elapsedMs: performance.now() - workloadStartedAt, acknowledgedRecords: result.acknowledgedRecords ?? 0,
        capacityRetryAttempts: result.capacityRetries.attempts, incompleteReason: result.incompleteReason,
        watchdogEvents: result.workerEvents.filter(event => event.type === 'no-progress-watchdog' || event.type === 'worker-unresponsive'),
        capacity: { ...result.capacity, activeEpisodes: workers.filter(worker => worker.capacityEpisode).map(worker => worker.capacityEpisode) },
        recoveryState: workers.filter(worker => worker.capacityEpisode).map(worker => ({ workerId: worker.workerId,
            organizationId: worker.organizationId, ...worker.capacityEpisode,
            pendingIndexCount: worker.lastResourceValue?.pendingIndexCount,
            pendingPersistenceCount: worker.lastResourceValue?.pendingPersistenceCount,
            lastHeartbeatAt: worker.lastHeartbeatAt ? new Date(worker.lastHeartbeatAt).toISOString() : null,
            lastPersistenceProgressAt: worker.lastPersistenceProgressAt ? new Date(worker.lastPersistenceProgressAt).toISOString() : null })),
        workerStatus: workers.map(worker => ({ workerId: worker.workerId, organizationId: worker.organizationId,
            lastHeartbeatAt: worker.lastHeartbeatAt ? new Date(worker.lastHeartbeatAt).toISOString() : null,
            lastSuccessfulOperationAt: worker.lastSuccessfulOperationAt ? new Date(worker.lastSuccessfulOperationAt).toISOString() : null,
            lastPersistenceProgressAt: worker.lastPersistenceProgressAt ? new Date(worker.lastPersistenceProgressAt).toISOString() : null,
            exit: worker.exit, fatalErrors: worker.fatalErrors })),
        pendingIndexCount, pendingPersistenceCount, persistenceRequests: sumPersistenceRequests(snapshots),
        filesystem: sumFilesystem(snapshots), hostCpu: cpuSamples.at(-1), hostMemory: hostMemorySamples.at(-1),
        workers: snapshots.map(({ workerId, organizationId, pid, pendingIndexCount, pendingPersistenceCount,
            memory, peakRssBytes, dbMemory, persistenceRequests, filesystem }) => ({ workerId, organizationId,
            pid, pendingIndexCount, pendingPersistenceCount, memory, peakRssBytes, dbMemory,
            persistenceRequests, filesystem })),
        resourceTimeline: result.resourceTimeline.slice(-workerCount * 10) }
    result.phaseSnapshots ??= []
    result.phaseSnapshots.push(checkpoint)
    const temporary = resolve(output, 'phase-snapshots.json.tmp')
    await writeFile(temporary, `${JSON.stringify({ status: result.status, phase: currentPhase,
        snapshots: result.phaseSnapshots }, null, 2)}\n`)
    await rename(temporary, resolve(output, 'phase-snapshots.json'))
    console.log(`BENCH_PHASE phase=${currentPhase} label=${label} acknowledged=${checkpoint.acknowledgedRecords}/${totalRecords} pendingIndex=${pendingIndexCount} pendingPersistence=${pendingPersistenceCount}`)
    return checkpoint
    })
    checkpointChain = task.catch(() => {})
    return task
}

try {
    await Promise.all(workers.map(worker => worker.ready))
    result.memoryPolicy = { thresholds: workers[0].readyMessage?.memoryPolicy,
        percentageBasis: 'percentage of available system memory captured once when each DB instance starts',
        harvestingBeginsAtPercent: workers[0].readyMessage?.memoryPolicy?.harvest?.startAt,
        capacityRejectionBeginsAtPercent: workers[0].readyMessage?.memoryPolicy?.capacity?.rejectAt,
        capacityAcceptanceResumesAtPercent: workers[0].readyMessage?.memoryPolicy?.capacity?.resumeAt,
        workerBaselines: workers.map(worker => ({ workerId: worker.workerId, organizationId: worker.organizationId,
            ...worker.readyMessage?.memoryBaseline })),
        workerPolicies: workers.map(worker => ({ workerId: worker.workerId, organizationId: worker.organizationId,
            ...worker.readyMessage?.memoryPolicy })) }
    result.capacityRetryPolicy.resumeBelowPercent = workers[0].readyMessage?.memoryPolicy?.capacity?.resumeAt ?? null
    runContext.capacityRetryPolicy.resumeBelowPercent = result.capacityRetryPolicy.resumeBelowPercent
    workloadStartedAt = performance.now()
    if (observationTimeoutMs) observationTimer = setTimeout(() => {
        observationLimitReached = true
        result.incompleteReason = `Configured observation limit of ${observationTimeoutMs}ms reached`
        resolveInterrupt()
    }, observationTimeoutMs)
    watchdogTimer = setInterval(() => {
        const now = Date.now()
        for (const worker of workers) {
            if (worker.expectedExit || worker.exit) continue
            const alive = worker.child.exitCode === null && worker.child.signalCode === null
            if (alive && heartbeatTimeoutMs && now - worker.lastHeartbeatAt > heartbeatTimeoutMs && !worker.unresponsiveReported) {
                worker.unresponsiveReported = true
                result.capacity.outcomes.workerUnresponsive++
                result.workerEvents.push({ type: 'worker-unresponsive', workerId: worker.workerId,
                    organizationId: worker.organizationId, detectedAt: new Date().toISOString(),
                    lastHeartbeatAt: new Date(worker.lastHeartbeatAt).toISOString(), lastSuccessfulOperationAt: new Date(worker.lastSuccessfulOperationAt).toISOString() })
                console.warn(`BENCH_WATCHDOG warning=worker-unresponsive worker=${worker.workerId} heartbeatAgeMs=${now - worker.lastHeartbeatAt}; continuing until stopped manually or workload completes`)
            }
            if (noProgressTimeoutMs && worker.pendingCreateBatch && now - worker.lastProgressAt > noProgressTimeoutMs && !worker.noProgressReported) {
                worker.noProgressReported = true
                result.workerEvents.push({ type: 'no-progress-watchdog', workerId: worker.workerId,
                    organizationId: worker.organizationId, detectedAt: new Date().toISOString(),
                    noProgressMs: now - worker.lastProgressAt, lastHeartbeatAt: new Date(worker.lastHeartbeatAt).toISOString(),
                    pendingPersistenceCount: worker.lastResourceValue?.pendingPersistenceCount,
                    pendingIndexCount: worker.lastResourceValue?.pendingIndexCount })
                console.warn(`BENCH_WATCHDOG warning=no-progress worker=${worker.workerId} noProgressMs=${now - worker.lastProgressAt}; continuing until stopped manually or workload completes`)
            }
        }
    }, 1000)
    assert.equal(new Set(workers.map(worker => worker.pid)).size, workerCount, 'each organization must have a distinct worker process')
    assert.equal(new Set(workers.map(worker => worker.organizationId)).size, workerCount, 'each worker must have a distinct organization')
    result.initializationMs = Date.now() - new Date(result.startedAt).getTime()
    const roots = new Map(workers.map(worker => [worker.workerId, {
        organizationId: worker.organizationId, storage: 'bench', database: 'app', array: configuredArrayName
    }]))
    const workerResults = new Map(workers.map(worker => [worker.workerId, {
        workerId: worker.workerId, organizationId: worker.organizationId, pid: worker.pid,
        records: worker.records, createAcknowledgementsMs: [], fixtureGenerationMs: 0,
        memoryAtStart: worker.readyMessage?.memory,
        memoryPolicy: worker.readyMessage?.memoryPolicy
    }]))
    const fixtureHashes = new Map(workers.map(worker => [worker.workerId, createHash('sha256')]))
    const workerStartedAt = new Map(workers.map(worker => [worker.workerId, performance.now()]))
    const bulkLatencies = []
    const bulkStart = performance.now()
    bulkStartAt = bulkStart
    workloadStartedAt = bulkStart
    cpuHostStart = readCpuTicks()
    previousCpu = cpuHostStart
    previousCpuAt = performance.now()
    cpuTimer = setInterval(sampleCpu, 1000)
    cpuTimerStarted = true
    currentPhase = 'bulk-create'
    checkpointTimer = setInterval(() => {
        writeCheckpoint('periodic').catch(error => {
            result.checkpointFailure = error.message
        })
    }, Number(process.env.BENCH_CHECKPOINT_MS ?? 5000))
    await writeCheckpoint('bulk-create-start')

    await awaitOrInterrupt(Promise.all(workers.map(async worker => {
        const stats = workerResults.get(worker.workerId)
        const root = roots.get(worker.workerId)
        const hash = fixtureHashes.get(worker.workerId)
        const workerStart = workerStartedAt.get(worker.workerId)
        for (let offset = 0; offset < worker.records; offset += batchSize) {
            if (interrupted) throw new BenchmarkInterrupted()
            const generationStart = performance.now()
            const records = Array.from({ length: Math.min(batchSize, worker.records - offset) }, (_, index) =>
                createRecord(offset + index, worker.records, worker.organizationId))
            hash.update(JSON.stringify(records))
            stats.fixtureGenerationMs += performance.now() - generationStart
            const before = performance.now()
            const operationId = `worker-${worker.workerId}-batch-${offset}`
            let response, retryAttempt = 0, debounceMs = 0, activeRequestMs = 0
            worker.pendingCreateBatch = { operationId, offset, records: Math.min(batchSize, worker.records - offset), startedAt: Date.now() }
            result.operations.attemptedBatches++
            while (!response) {
                const attemptStarted = performance.now()
                try {
                    response = await worker.rpc('createBatch', { root, records, operationId })
                    activeRequestMs += performance.now() - attemptStarted
                } catch (error) {
                    activeRequestMs += performance.now() - attemptStarted
                    if (error.code === 'REQUEST_TIMEOUT') {
                        const timeoutEvent = { type: 'request-timeout', workerId: worker.workerId,
                            organizationId: worker.organizationId, operationId, offset, records: records.length,
                            timedOutAt: new Date().toISOString(), requestTimeoutMs }
                        result.workerEvents.push(timeoutEvent)
                        let status
                        try { status = await worker.rpc('operationStatus', { operationId }) }
                        catch (statusError) {
                            timeoutEvent.outcome = 'unknown'
                            timeoutEvent.statusQueryError = statusError.message
                            result.capacity.outcomes.requestTimeoutsUnknownOutcome++
                            if (statusError.code === 'REQUEST_TIMEOUT') {
                                result.capacity.outcomes.workerUnresponsive++
                                result.workerEvents.push({ type: 'worker-unresponsive-during-outcome-check', workerId: worker.workerId,
                                    organizationId: worker.organizationId, operationId, detectedAt: new Date().toISOString(),
                                    lastHeartbeatAt: new Date(worker.lastHeartbeatAt).toISOString() })
                                throw new BenchmarkIncomplete(`Worker ${worker.workerId} did not answer operation outcome verification; mutation outcome is unknown`)
                            }
                            throw Object.assign(statusError, { outcomeUnknown: true, operationId })
                        }
                        while (status.state === 'running') {
                            timeoutEvent.outcome = 'still-running'
                            await sleepRetryDelay()
                            status = await worker.rpc('operationStatus', { operationId })
                        }
                        const statusOutcome = classifyOperationStatus(status)
                        if (statusOutcome === 'verified-success') {
                            response = status.value
                            timeoutEvent.outcome = 'verified-succeeded'
                            result.capacity.outcomes.requestTimeoutsVerified++
                        } else if (statusOutcome === 'verified-capacity-signal') {
                            timeoutEvent.outcome = 'verified-capacity-rejection'
                            result.capacity.outcomes.requestTimeoutsVerified++
                            Object.assign(error, status.error, { code: status.error?.code ?? 'DB_CAPACITY_EXCEEDED', capacity: status.error?.capacity })
                        } else if (statusOutcome === 'verified-failure') {
                            timeoutEvent.outcome = 'verified-failed'
                            result.capacity.outcomes.requestTimeoutsVerified++
                            result.capacity.outcomes.unrecoverableFailures++
                            throw Object.assign(new Error(status.error?.message ?? 'Timed-out operation failed'), { code: status.error?.code ?? 'DB_OPERATION_FAILED' })
                        } else if (statusOutcome === 'verified-not-started') {
                            // The worker confirms it never registered this stable operation ID; retrying it cannot duplicate a mutation.
                            timeoutEvent.outcome = 'verified-not-started'
                            result.workerEvents.push({ type: 'timed-out-operation-verified-not-started', workerId: worker.workerId,
                                organizationId: worker.organizationId, operationId, verifiedAt: new Date().toISOString() })
                            await sleepRetryDelay()
                            continue
                        }
                    }
                    if (response) break
                    if (!isCapacitySignal(error)) throw error
                    const now = Date.now()
                    let episode = worker.capacityEpisode
                    if (!episode) {
                        const snapshot = worker.lastSnapshot ?? {}
                        episode = worker.capacityEpisode = { workerId: worker.workerId, organizationId: worker.organizationId,
                            operationId, offset, records: records.length, startedAt: new Date(now).toISOString(),
                            acknowledgedRecordsAtStart: result.acknowledgedRecords ?? 0,
                            memoryUsedPercentAtStart: error.capacity?.usedPercent ?? snapshot.dbMemory?.nodeUsedPercent ?? null,
                            capacityThresholdPercent: error.capacity?.thresholdPercent ?? worker.readyMessage?.memoryPolicy?.capacity?.rejectAt ?? null,
                            capacityResumeBelowPercent: worker.readyMessage?.memoryPolicy?.capacity?.resumeAt ?? null,
                            pendingPersistenceAtStart: snapshot.pendingPersistenceCount ?? null,
                            pendingIndexAtStart: snapshot.pendingIndexCount ?? null,
                            persistenceCompletedAtStart: snapshot.persistenceRequests?.fulfilledRequests ?? 0,
                            filesystemWritesCompletedAtStart: (snapshot.filesystem?.['leaf.writeFile']?.completedCalls ?? 0) +
                                (snapshot.filesystem?.['branch.writeFile']?.completedCalls ?? 0),
                            signals: 0, retryAttempts: 0, debounceMs: 0 }
                        result.capacity.episodes.push(episode)
                    }
                    episode.signals++; result.capacity.signals++; result.capacity.outcomes.capacitySignals++
                    retryAttempt++; episode.retryAttempts++; result.capacity.retries++; result.capacity.outcomes.retryAttempts++
                    const delayMs = retryIntervalMs
                    const event = { workerId: worker.workerId, organizationId: worker.organizationId, operationId, offset,
                        records: records.length, attempt: retryAttempt, delayMs,
                        signaledAt: new Date().toISOString(), reason: error.message, errorCode: error.code,
                        memory: error.capacity, pendingPersistenceCount: worker.lastResourceValue?.pendingPersistenceCount,
                        pendingIndexCount: worker.lastResourceValue?.pendingIndexCount }
                    result.capacityRetries.attempts++
                    result.capacityRetries.events.push(event)
                    result.capacityRetries.totalDelayMs += delayMs
                    console.warn(`BENCH_CAPACITY worker=${worker.workerId} operation=${operationId} attempt=${retryAttempt} delayMs=${delayMs} used=${error.capacity?.usedPercent ?? 'unknown'} threshold=${error.capacity?.thresholdPercent ?? 'unknown'} resumeBelow=${episode.capacityResumeBelowPercent ?? 'unset'}`)
                    const debounceStarted = performance.now()
                    await sleepRetryDelay()
                    const waited = performance.now() - debounceStarted
                    debounceMs += waited; episode.debounceMs += waited
                    result.capacity.debounceMs += waited
                }
            }
            const acknowledgementMs = performance.now() - before
            worker.pendingCreateBatch = undefined
            worker.lastSuccessfulOperationAt = Date.now()
            worker.noProgressReported = false
            result.operations.successfulBatches++
            result.operations.activeRequestMs += activeRequestMs
            result.operations.capacityDebounceMs += debounceMs
            if (worker.capacityEpisode) {
                const episode = worker.capacityEpisode, snapshot = worker.lastSnapshot ?? {}
                episode.recoveredAt = new Date().toISOString()
                episode.operationResumedAt = episode.recoveredAt
                episode.capacityAvailableAt ??= episode.recoveredAt
                episode.capacityClearDurationMs ??= Date.now() - new Date(episode.startedAt).getTime()
                episode.recoveryDurationMs = Date.now() - new Date(episode.startedAt).getTime()
                episode.acknowledgedRecordsAtRecovery = (result.acknowledgedRecords ?? 0) + (response.count ?? 0)
                episode.memoryUsedPercentAtRecovery = snapshot.dbMemory?.nodeUsedPercent ?? null
                episode.memoryReclaimedPercentPoints = episode.memoryUsedPercentAtStart === null || episode.memoryUsedPercentAtRecovery === null
                    ? null : episode.memoryUsedPercentAtStart - episode.memoryUsedPercentAtRecovery
                episode.pendingPersistenceAtRecovery = snapshot.pendingPersistenceCount ?? null
                episode.pendingIndexAtRecovery = snapshot.pendingIndexCount ?? null
                episode.persistenceCompletedDuringRecovery = Math.max(0, (snapshot.persistenceRequests?.fulfilledRequests ?? 0) - episode.persistenceCompletedAtStart)
                result.capacity.recoveredOperations++; result.capacity.outcomes.successfulRecoveries++
                result.capacity.outcomes.successful++
                worker.capacityEpisode = undefined
            } else result.capacity.outcomes.successful++
            stats.createAcknowledgementsMs.push(acknowledgementMs)
            bulkLatencies.push(acknowledgementMs)
            result.acknowledgedRecords = (result.acknowledgedRecords ?? 0) + response.count
            assert.equal(response.count, records.length, `worker ${worker.workerId} acknowledged the batch`)
            if (offset + records.length === worker.records || (offset + records.length) % 10000 === 0)
                console.log(`BENCH_PROGRESS worker=${worker.workerId} organization=${worker.organizationId} acknowledged=${offset + records.length}/${worker.records}`)
        }
        stats.fixtureHash = hash.digest('hex')
        stats.createAcknowledgementWallMs = performance.now() - workerStart
        stats.snapshotAfterAcknowledgement = await worker.rpc('snapshot')
        stats.pendingAfterAcknowledgement = stats.snapshotAfterAcknowledgement.pendingIndexCount
    })))
    const allAcknowledgedAt = performance.now()
    bulkEndAt = allAcknowledgedAt
    result.operations.effectiveWallMs = allAcknowledgedAt - bulkStart
    result.bulkCreate = {
        requests: bulkLatencies.length, records: totalRecords,
        acknowledgementWallMs: allAcknowledgedAt - bulkStart,
        fixtureGenerationMs: [...workerResults.values()].reduce((sum, stats) => sum + stats.fixtureGenerationMs, 0),
        acknowledgementWallMsExcludingFixtureGeneration: allAcknowledgedAt - bulkStart -
            [...workerResults.values()].reduce((sum, stats) => sum + stats.fixtureGenerationMs, 0),
        requestsPerSecond: bulkLatencies.length * 1000 / (allAcknowledgedAt - bulkStart),
        recordsPerSecond: totalRecords * 1000 / (allAcknowledgedAt - bulkStart),
        requestLatency: latencyStats(bulkLatencies),
        workers: [...workerResults.values()].map(({ createAcknowledgementsMs, ...stats }) => ({
            ...stats, batchRequestLatency: latencyStats(createAcknowledgementsMs)
        }))
    }
    result.pendingIndexAfterAcknowledgement = [...workerResults.values()].reduce((sum, stats) => sum + stats.pendingAfterAcknowledgement, 0)
    result.pendingPersistenceAfterAcknowledgement = (await Promise.all(workers.map(worker => worker.rpc('snapshot'))))
        .reduce((sum, snapshot) => sum + snapshot.pendingPersistenceCount, 0)
    currentPhase = 'crud-acknowledged-index-pending'
    await writeCheckpoint('crud-acknowledged')

    const drainStart = performance.now()
    currentPhase = 'index-drain'
    const drainResults = await awaitOrInterrupt(Promise.all(workers.map(worker => worker.rpc('drainIndex'))))
    result.indexDrainMs = performance.now() - drainStart
    result.createAndIndexMs = performance.now() - bulkStart
    result.pendingIndexAtIndexReady = drainResults.reduce((sum, row) => sum + row.pendingIndexCount, 0)
    result.pendingPersistenceAtIndexReady = drainResults.reduce((sum, row) => sum + row.pendingPersistenceCount, 0)
    result.indexDrainByWorker = drainResults.map(row => ({ workerId: row.workerId,
        organizationId: row.organizationId, pendingBeforeDrain: row.pendingBefore,
        pendingIndexAfterDrain: row.pendingIndexCount, pendingPersistenceAtIndexReady: row.pendingPersistenceCount,
        cpuUsage: row.cpuUsage, gc: row.gc, drainMs: row.drainMs, processMemory: row.memory, peakRssBytes: row.peakRssBytes,
        dbMemory: row.dbMemory }))
    result.persistenceRequestsAtIndexReady = sumPersistenceRequests(drainResults)
    result.filesystemAtIndexReady = sumFilesystem(drainResults)
    result.persistenceWriteAccountingAtIndexReady = writeAccounting(result.persistenceRequestsAtIndexReady, result.filesystemAtIndexReady)
    currentPhase = 'index-ready'
    await writeCheckpoint('index-ready')
    result.timeToAllAcknowledgedAndIndexedMs = result.createAndIndexMs
    if (waitForPersistenceDrain) {
        currentPhase = 'persistence-drain'
        const persistenceDrainStarted = performance.now()
        const drained = await awaitOrInterrupt(Promise.all(workers.map(worker => worker.rpc('drainPersistence'))))
        result.persistenceDrainMs = performance.now() - persistenceDrainStarted
        result.persistenceDrain = { requested: true, completed: drained.every(row => row.pendingPersistenceCount === 0),
            completedAt: new Date().toISOString(), durationMs: result.persistenceDrainMs,
            pendingAtStart: drained.reduce((sum, row) => sum + row.pendingBefore, 0),
            pendingAtEnd: drained.reduce((sum, row) => sum + row.pendingPersistenceCount, 0) }
        result.timeToPersistenceDrainedMs = performance.now() - bulkStart
        await writeCheckpoint('persistence-drained')
    }

    if (crudOperations > 0) {
    const crudFixtures = new Map(workers.map(worker => [worker.workerId,
        Array.from({ length: crudOperations }, (_, index) => {
            const record = createRecord(worker.records + index, worker.records + crudOperations, worker.organizationId)
            record.group = 'crud-sample'
            return record
        })]))

    const runCrudPhase = async (name, makeRequest, mutating = false) => {
        const pendingBefore = await Promise.all(workers.map(worker => worker.rpc('snapshot')))
        const phaseStart = performance.now()
        const allLatencies = []
        const perWorker = await Promise.all(workers.map(async worker => {
            const latencies = []
            const fixtures = crudFixtures.get(worker.workerId)
            const root = roots.get(worker.workerId)
            const workerStart = performance.now()
            let acknowledgedRecords = 0, nextIndex = 0
            const runRequests = async () => {
                for (;;) {
                    const index = nextIndex++
                    if (index >= crudOperations) return
                    const before = performance.now()
                    const response = await worker.rpc('crud', { request: { ...root, ...makeRequest(fixtures[index], index) } })
                    const latency = performance.now() - before
                    latencies.push(latency)
                    allLatencies.push(latency)
                    assert.equal(response.count, 1, `${name} returns one record per request`)
                    if (name === 'create') fixtures[index].uuid = response.uuid
                    acknowledgedRecords += response.count
                }
            }
            await Promise.all(Array.from({ length: perWorkerConcurrency }, runRequests))
            return { workerId: worker.workerId, organizationId: worker.organizationId,
                requests: crudOperations, records: acknowledgedRecords,
                acknowledgementWallMs: performance.now() - workerStart,
                requestLatency: latencyStats(latencies) }
        }))
        const acknowledgementWallMs = performance.now() - phaseStart
        const pendingAfterAcknowledgement = await Promise.all(workers.map(worker => worker.rpc('snapshot')))
        let indexDrainMs = 0
        let drainResults = []
        if (mutating) {
            const indexStart = performance.now()
            drainResults = await Promise.all(workers.map(worker => worker.rpc('drainIndex')))
            indexDrainMs = performance.now() - indexStart
        }
        const requests = perWorker.reduce((sum, row) => sum + row.requests, 0)
        const records = perWorker.reduce((sum, row) => sum + row.records, 0)
        const acknowledgement = latencyStats(allLatencies)
        result.operations.sampleCrud[name] = {
            requests, records, acknowledgementWallMs,
            requestsPerSecond: requests * 1000 / acknowledgementWallMs,
            recordsPerSecond: records * 1000 / acknowledgementWallMs,
            requestConcurrency: workerCount * perWorkerConcurrency, perWorkerConcurrency,
            acknowledgement, indexDrainPerformed: mutating, indexDrainMs,
            pendingIndexBefore: pendingBefore.reduce((sum, row) => sum + row.pendingIndexCount, 0),
            pendingIndexAfterAcknowledgement: pendingAfterAcknowledgement.reduce((sum, row) => sum + row.pendingIndexCount, 0),
            pendingPersistenceAfterAcknowledgement: pendingAfterAcknowledgement.reduce((sum, row) => sum + row.pendingPersistenceCount, 0),
            pendingIndexAfterDrain: (mutating ? drainResults : pendingAfterAcknowledgement).reduce((sum, row) => sum + row.pendingIndexCount, 0),
            pendingPersistenceAfterDrain: (mutating ? drainResults : pendingAfterAcknowledgement).reduce((sum, row) => sum + row.pendingPersistenceCount, 0),
            workers: perWorker.map(row => {
                const before = pendingBefore.find(snapshot => snapshot.workerId === row.workerId)
                const afterAck = pendingAfterAcknowledgement.find(snapshot => snapshot.workerId === row.workerId)
                const afterIndex = drainResults.find(snapshot => snapshot.workerId === row.workerId)
                return { ...row, requestLatency: row.requestLatency,
                    memoryBefore: before?.memory, memoryAfterAcknowledgement: afterAck?.memory,
                    memoryAfterIndexDrain: afterIndex?.memory,
                    pendingPersistenceBefore: before?.pendingPersistenceCount,
                    pendingPersistenceAfterAcknowledgement: afterAck?.pendingPersistenceCount,
                    pendingPersistenceAfterIndexDrain: (afterIndex ?? afterAck)?.pendingPersistenceCount }
            })
        }
        return result.operations.sampleCrud[name]
    }
    const phaseRequest = (record, method, update = false) => ({ execute: `object.${method}`,
        object: { uuid: record.uuid, ...(update ? { '$inc.revision': 1 } : {}) } })
    await runCrudPhase('create', record => ({ execute: 'object.create', object: record }), true)
    await runCrudPhase('readByUuid', record => phaseRequest(record, 'read'))
    await runCrudPhase('indexedRead', () => ({ execute: 'object.read', filter: { query: { group: 'crud-sample' }, limit: 1 } }))
    await runCrudPhase('update', record => phaseRequest(record, 'update', true), true)
    await Promise.all(workers.map(worker => worker.rpc('validate', { root: roots.get(worker.workerId), deleted: false })))
    await runCrudPhase('delete', record => phaseRequest(record, 'delete'), true)
    await Promise.all(workers.map(worker => worker.rpc('validate', { root: roots.get(worker.workerId), deleted: true })))
    const crudPhases = Object.values(result.operations.sampleCrud)
    const sampleRequests = crudPhases.reduce((sum, phase) => sum + phase.requests, 0)
    const sampleRecords = crudPhases.reduce((sum, phase) => sum + phase.records, 0)
    const sampleAckMs = crudPhases.reduce((sum, phase) => sum + phase.acknowledgementWallMs, 0)
    const sampleDrainMs = crudPhases.reduce((sum, phase) => sum + phase.indexDrainMs, 0)
    result.operations.overall = {
        requests: result.bulkCreate.requests + sampleRequests,
        recordOperations: totalRecords + sampleRecords,
        acknowledgementWallMs: result.bulkCreate.acknowledgementWallMs + sampleAckMs,
        indexDrainMs: result.indexDrainMs + sampleDrainMs,
        endToEndMs: result.createAndIndexMs + sampleAckMs + sampleDrainMs,
        requestsPerSecond: (result.bulkCreate.requests + sampleRequests) * 1000 /
            (result.bulkCreate.acknowledgementWallMs + sampleAckMs),
        recordOperationsPerSecond: (totalRecords + sampleRecords) * 1000 /
            (result.bulkCreate.acknowledgementWallMs + sampleAckMs)
    }
    }
    if (waitForPersistenceDrain && crudOperations > 0) {
        const started = performance.now()
        await Promise.all(workers.map(worker => worker.rpc('drainPersistence')))
        result.finalPersistenceDrainMs = performance.now() - started
        currentPhase = 'final-persistence-drain'
        await writeCheckpoint('final-persistence-drained')
    }
    result.finalWorkers = crudOperations > 0
        ? await Promise.all(workers.map(worker => worker.rpc('snapshot')))
        : drainResults
    result.gc = result.finalWorkers.reduce((total, worker) => {
        for (const key of Object.keys(total)) total[key] += worker.gc?.[key] ?? 0
        return total
    }, { count: 0, durationMs: 0, major: 0 })
    result.storageTiming = 'Mutation fulfillment follows each worker persistenceRequests.mutationReturnContract. Queue entries include pending/in-flight/failed state; filesystem counters alone measure completed file I/O.'
    result.persistenceRequestsAtEnd = sumPersistenceRequests(result.finalWorkers)
    result.filesystemAtEnd = sumFilesystem(result.finalWorkers)
    result.persistenceWriteAccountingAtEnd = writeAccounting(result.persistenceRequestsAtEnd, result.filesystemAtEnd)
    if (cpuTimerStarted) {
        clearInterval(cpuTimer)
        sampleCpu()
        cpuTimerStarted = false
    }
    result.hostCpu = {
        sampleCount: cpuSamples.length,
        averageBusyPercentAcrossLogicalCpus: cpuSamples.length ? cpuSamples.reduce((sum, row) => sum + row.busyPercent, 0) / cpuSamples.length : null,
        peakBusyPercentAcrossLogicalCpus: cpuSamples.length ? Math.max(...cpuSamples.map(row => row.busyPercent)) : null,
        averageIowaitPercent: cpuSamples.length ? cpuSamples.reduce((sum, row) => sum + row.iowaitPercent, 0) / cpuSamples.length : null,
        samples: cpuSamples
    }
    result.hostMemory = {
        sampleCount: hostMemorySamples.length,
        totalBytes: hostMemorySamples.at(-1)?.total ?? totalmem(),
        averageUsedPercent: hostMemorySamples.length ? hostMemorySamples.reduce((sum, row) => sum + row.max, 0) / hostMemorySamples.length : null,
        peakUsedPercent: hostMemorySamples.length ? Math.max(...hostMemorySamples.map(row => row.max)) : null,
        samples: hostMemorySamples
    }
    result.memory ??= { aggregatePeakObservedRssBytes: 0, workers: {} }
    result.memory.workerPeakRssSumBytes = [...workerPeakMemory.values()].reduce((sum, value) => sum + value, 0)
    result.memory.driver = process.memoryUsage()
    result.telemetry = result.finalWorkers.map(row => ({ workerId: row.workerId,
        organizationId: row.organizationId, dbMemory: row.dbMemory }))
    result.correctness = {
        uuidModeVerified: result.finalWorkers.every(worker => worker.uuidInputs?.[idMode] === worker.records + crudOperations && worker.uuidInputs?.[idMode === 'supplied' ? 'generated' : 'supplied'] === 0),
        identityModeVerified: result.finalWorkers.every(worker => idMode === 'generated'
            ? worker.identityInputs?.uuidGenerated === worker.records + crudOperations && worker.identityInputs?.uuidSupplied === 0
            : worker.identityInputs?.uuidSupplied === worker.records + crudOperations && worker.identityInputs?.uuidGenerated === 0),
        oneOrganizationPerWorker: true,
        allWorkersUsed: new Set(result.finalWorkers.map(row => row.workerId)).size === workerCount,
        distinctWorkerProcesses: new Set(result.finalWorkers.map(row => row.pid)).size === workerCount,
        allRecordsAcknowledged: result.bulkCreate.records === totalRecords,
        indexReadyOnAllWorkers: result.pendingIndexAtIndexReady === 0,
        crudSamplesPassed: crudOperations > 0 ? true : 'not run; workload ends at index-ready'
    }
    assert.equal(result.correctness.uuidModeVerified, true, 'the DB received the configured UUID source')
    assert.equal(result.correctness.identityModeVerified, true, 'DB-generated mode omitted both IDs and DB returned generated identifiers')
    result.uuidExistence = {
        checksAtIndexReady: result.persistenceRequestsAtIndexReady.leafExistenceChecks,
        physicalAccessAtIndexReady: result.filesystemAtIndexReady['leaf.access']?.startedCalls ?? 0,
        meanRequestWaitMsAtIndexReady: result.persistenceRequestsAtIndexReady.leafExistenceChecks
            ? result.persistenceRequestsAtIndexReady.leafExistenceWaitMs / result.persistenceRequestsAtIndexReady.leafExistenceChecks : 0,
        maxRequestWaitMsAtIndexReady: result.persistenceRequestsAtIndexReady.maxLeafExistenceWaitMs,
        note: 'Request waits overlap within each batch and include event-loop scheduling/CPU contention. Their sum is not wall-clock time or disk service time.'
    }
    if (idMode === 'generated') assert.equal(result.uuidExistence.checksAtIndexReady, 0, 'generated UUID creation must not submit existence checks')
    await writeCheckpoint('workload-validated')
    result.status = 'passed'
} catch (error) {
    if (error instanceof BenchmarkIncomplete || observationLimitReached) {
        result.status = 'incomplete'
        result.incompleteReason ??= error.message
        result.recoveryState = { activeEpisodes: workers.filter(worker => worker.capacityEpisode).map(worker => worker.capacityEpisode),
            workers: workers.map(worker => ({ workerId: worker.workerId, organizationId: worker.organizationId,
                lastHeartbeatAt: worker.lastHeartbeatAt ? new Date(worker.lastHeartbeatAt).toISOString() : null,
                lastSuccessfulOperationAt: worker.lastSuccessfulOperationAt ? new Date(worker.lastSuccessfulOperationAt).toISOString() : null,
                lastPersistenceProgressAt: worker.lastPersistenceProgressAt ? new Date(worker.lastPersistenceProgressAt).toISOString() : null,
                lastResourceValue: worker.lastResourceValue, exit: worker.exit })) }
        if (currentPhase !== 'worker-initialization') await writeCheckpoint('observation-limit').catch(checkpointError => { result.checkpointFailure = checkpointError.message })
    } else if (error instanceof BenchmarkInterrupted || interrupted) {
        result.status = 'stopped'
        result.stopReason = 'SIGINT requested; partial measurements and the latest queue snapshot were saved.'
        if (currentPhase !== 'worker-initialization')
            await writeCheckpoint('interrupted').catch(checkpointError => { result.checkpointFailure = checkpointError.message })
    } else {
        result.status = 'failed'
        result.failure = { message: error.message, stack: error.stack, workerId: error.workerId }
        result.capacity.outcomes.unrecoverableFailures++
        if (currentPhase !== 'worker-initialization')
            await writeCheckpoint('failed').catch(checkpointError => { result.checkpointFailure = checkpointError.message })
        process.exitCode = 1
    }
} finally {
    clearInterval(checkpointTimer)
    clearInterval(watchdogTimer)
    clearTimeout(observationTimer)
    await checkpointChain
    process.removeListener('SIGINT', onInterrupt)
    if (cpuTimerStarted) { clearInterval(cpuTimer); sampleCpu() }
    // Preserve workload outcomes before removing a potentially million-file fixture.
    await writeFile(resolve(output, 'workload-result.json'), `${JSON.stringify(result, null, 2)}\n`)
    await terminateWorkers()
    const observedAtMs = Date.now()
    for (const episode of result.capacity.episodes) if (!episode.recoveredAt) {
        episode.observationEndedAt = new Date(observedAtMs).toISOString()
        episode.observationDurationMs = observedAtMs - new Date(episode.startedAt).getTime()
    }
    result.capacity.totalWorkerPressureMs = result.capacity.episodes.reduce((sum, episode) => sum +
        (episode.recoveryDurationMs ?? episode.observationDurationMs ?? 0), 0)
    result.capacity.pressureWallMs = intervalUnionMs(result.capacity.episodes.map(episode => [Date.parse(episode.startedAt),
        Date.parse(episode.recoveredAt ?? episode.observationEndedAt)]))
    if (bulkStartAt) {
        // Effective ingestion throughput ends at the final acknowledgement, not
        // after index catch-up, CRUD sampling, or optional persistence drain.
        const elapsedMs = Math.max(0, (bulkEndAt ?? performance.now()) - bulkStartAt)
        const activeWallMs = Math.max(0, elapsedMs - result.capacity.pressureWallMs)
        const acknowledged = result.acknowledgedRecords ?? 0
        result.operations.effectiveWallMs = elapsedMs
        result.operations.effectiveRecordsPerSecond = elapsedMs ? acknowledged * 1000 / elapsedMs : null
        result.operations.activeProcessingWallMs = activeWallMs
        result.operations.activeRecordsPerSecond = activeWallMs ? acknowledged * 1000 / activeWallMs : null
        result.operations.operationsPerSecondPerWorker = elapsedMs && workerCount ? acknowledged * 1000 / elapsedMs / workerCount : null
        result.operations.perWorkerActiveRequestRecordsPerSecond = result.operations.activeRequestMs
            ? acknowledged * 1000 / result.operations.activeRequestMs : null
        result.operations.capacityPressureWallMs = result.capacity.pressureWallMs
    }
    const timeline = result.resourceTimeline
    result.persistenceThroughput = {
        duringIngestion: rateFromTimeline(timeline.filter(sample => sample.phase === 'bulk-create')),
        duringHarvest: rateFromTimeline(timeline.filter(sample => sample.harvestActive)),
        duringCapacityRecovery: rateFromTimeline(timeline.filter(sample => sample.capacityRecovery)),
        acrossObservation: rateFromTimeline(timeline),
        persistenceDrainWaited: waitForPersistenceDrain,
        timeToPersistenceDrainedMs: result.timeToPersistenceDrainedMs ?? null,
        pendingAtIndexReady: result.pendingPersistenceAtIndexReady ?? null
    }
    result.workerStatus = workers.map(worker => ({ workerId: worker.workerId, organizationId: worker.organizationId,
        pid: worker.pid, lastHeartbeatAt: worker.lastHeartbeatAt ? new Date(worker.lastHeartbeatAt).toISOString() : null,
        lastSuccessfulOperationAt: worker.lastSuccessfulOperationAt ? new Date(worker.lastSuccessfulOperationAt).toISOString() : null,
        lastPersistenceProgressAt: worker.lastPersistenceProgressAt ? new Date(worker.lastPersistenceProgressAt).toISOString() : null,
        exit: worker.exit, fatalErrors: worker.fatalErrors ?? [], latestSnapshot: worker.lastSnapshot && {
            acknowledgedRecords: worker.lastSnapshot.acknowledgedRecords, pendingIndexCount: worker.lastSnapshot.pendingIndexCount,
            pendingPersistenceCount: worker.lastSnapshot.pendingPersistenceCount, memory: worker.lastSnapshot.memory,
            dbMemory: worker.lastSnapshot.dbMemory } }))
    result.completedAt = new Date().toISOString()
    result.runContext = runContext
    await writeFile(resolve(output, 'result.json'), `${JSON.stringify(result, null, 2)}\n`)
    const rows = result.operations ? [
        ...(result.bulkCreate ? [['bulkCreate', { requests: result.bulkCreate.requests, records: result.bulkCreate.records,
            acknowledgementWallMs: result.bulkCreate.acknowledgementWallMs,
            requestsPerSecond: result.bulkCreate.requestsPerSecond,
            recordsPerSecond: result.bulkCreate.recordsPerSecond,
            acknowledgement: result.bulkCreate.requestLatency, indexDrainMs: result.indexDrainMs ?? 0 }]] : []),
        ...Object.entries(result.operations.sampleCrud),
        ...(result.operations.overall ? [['overall', result.operations.overall]] : [])
    ] : []
    const operationRows = rows.map(([name, row]) => `| ${name} | ${row.requests} | ${row.records ?? row.recordOperations} | ${row.acknowledgementWallMs.toFixed(2)} | ${row.requestsPerSecond.toFixed(1)} | ${(row.recordsPerSecond ?? row.recordOperationsPerSecond).toFixed(1)} | ${row.acknowledgement?.averageMs?.toFixed(3) ?? '-'} | ${row.acknowledgement?.p95Ms?.toFixed(3) ?? '-'} | ${row.indexDrainMs.toFixed(2)} |`).join('\n')
    let report = `# Worker organization affinity benchmark\n\nStatus: ${result.status}. Total records: ${totalRecords.toLocaleString()}; workers and organizations: ${workerCount}; persistence mode: ${persistenceMode}; persistence root: ${result.persistenceRoot}; UUID mode: ${idMode}. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.\n\n## Assignment\n\n| Worker | Organization | Records | PID |\n| --- | --- | ---: | ---: |\n${assignments.map(row => `| ${row.workerId} | ${row.organizationId} | ${row.records.toLocaleString()} | ${workers.find(worker => worker.workerId === row.workerId)?.pid ?? '-'} |`).join('\n')}\n\n## Throughput and acknowledgements\n\nCRUD request loops use the configured per-worker concurrency and run concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are removed, while an explicitly configured persistence root is retained.\n\n| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |\n| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n${operationRows}\n\nBulk create → in-memory indexes ready: ${((result.createAndIndexMs ?? 0) / 1000).toFixed(2)} s. In-memory index catch-up after bulk acknowledgement: ${((result.indexDrainMs ?? 0) / 1000).toFixed(2)} s. Pending index items at index-ready: ${result.pendingIndexAtIndexReady ?? 'not reached'}. Adapter-owned queued resource entries at index-ready: ${result.pendingPersistenceAtIndexReady ?? 'not sampled'}. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.\n\nHost CPU average across ${availableParallelism()} available logical CPUs: ${result.hostCpu?.averageBusyPercentAcrossLogicalCpus?.toFixed(2) ?? 'not sampled'}%. Host memory average used: ${result.hostMemory?.averageUsedPercent?.toFixed(2) ?? 'not sampled'}%; peak sampled used: ${result.hostMemory?.peakUsedPercent?.toFixed(2) ?? 'not sampled'}%. Observed aggregate worker RSS peak: ${((result.memory?.aggregatePeakObservedRssBytes ?? 0) / 1048576).toFixed(1)} MiB. Sum of per-worker peak RSS values: ${((result.memory?.workerPeakRssSumBytes ?? 0) / 1048576).toFixed(1)} MiB; individual peaks may not be simultaneous.\n\nDisk mode note: ${persistenceMode === 'local' ? 'real local persistence adapter attached.' : persistenceMode === 'noop' ? 'no-op adapter; no physical I/O.' : 'persistence adapter disabled; in-memory-only run.'} Correctness: ${JSON.stringify(result.correctness ?? result.failure)}.\n`
    const capacity = result.capacity
    report += `\n## Capacity, recovery and operation outcomes\n\nConfigured request timeout: ${requestTimeoutMs} ms; retry debounce: ${retryIntervalMs} ms; observation limit: ${observationTimeoutMs || 'unlimited'} ms; no-progress watchdog: ${noProgressTimeoutMs || 'disabled'} ms; heartbeat timeout: ${heartbeatTimeoutMs} ms. Capacity is a retryable lifecycle signal. A timed-out create batch retains a stable operation ID and is checked on its worker before retrying.\n\n| Outcome | Count |\n| --- | ---: |\n| Successful batches | ${capacity.outcomes.successful} |\n| Capacity signals | ${capacity.outcomes.capacitySignals} |\n| Retry attempts | ${capacity.outcomes.retryAttempts} |\n| Successful recoveries | ${capacity.outcomes.successfulRecoveries} |\n| Timed-out requests with verified outcomes | ${capacity.outcomes.requestTimeoutsVerified} |\n| Timed-out mutations with unknown outcome | ${capacity.outcomes.requestTimeoutsUnknownOutcome} |\n| Unresponsive workers | ${capacity.outcomes.workerUnresponsive} |\n| Unexpected worker exits | ${capacity.outcomes.workerCrashes} |\n| Unrecoverable operational failures | ${capacity.outcomes.unrecoverableFailures} |\n| Total debounce time (worker-ms) | ${capacity.debounceMs.toFixed(1)} |\n| Total capacity pressure (worker-ms) | ${capacity.totalWorkerPressureMs.toFixed(1)} |\n| Overlapping pressure time (wall-ms) | ${capacity.pressureWallMs.toFixed(1)} |\n\nPer-worker recovery episodes, termination details, resource samples, queue progress and failure stacks are recorded in result.json and phase-snapshots.json. Worker liveness, successful DB acknowledgements and persistence completions have separate timestamps. Benchmark status is **${result.status}**${result.incompleteReason ? `: ${result.incompleteReason}` : ''}.\n\n## Throughput and persistence progress\n\n| Metric | Value |\n| --- | ---: |\n| Acknowledged records | ${(result.acknowledgedRecords ?? 0).toLocaleString()} / ${totalRecords.toLocaleString()} |\n| Active records/s (capacity-pressure wall time excluded) | ${result.operations.activeRecordsPerSecond?.toFixed(1) ?? 'not reached'} |\n| Effective records/s (including recovery and debounce) | ${result.operations.effectiveRecordsPerSecond?.toFixed(1) ?? 'not reached'} |\n| Effective records/s per assigned worker/core | ${result.operations.operationsPerSecondPerWorker?.toFixed(1) ?? 'not reached'} |\n| Aggregated active request records/s | ${result.operations.perWorkerActiveRequestRecordsPerSecond?.toFixed(1) ?? 'not reached'} |\n| Time until all records acknowledged and indexed | ${result.timeToAllAcknowledgedAndIndexedMs?.toFixed(1) ?? 'not reached'} ms |\n| Time until persistence drained | ${result.timeToPersistenceDrainedMs?.toFixed(1) ?? (waitForPersistenceDrain ? 'not reached' : 'not waited; index-ready is the default endpoint')} |\n| Persistence completions/s during ingestion | ${result.persistenceThroughput?.duringIngestion?.operationsPerSecond?.toFixed(1) ?? 'not sampled'} |\n| Persistence completions/s during capacity recovery | ${result.persistenceThroughput?.duringCapacityRecovery?.operationsPerSecond?.toFixed(1) ?? 'not sampled'} |\n| Filesystem writes/s during ingestion | ${result.persistenceThroughput?.duringIngestion?.filesystemWritesPerSecond?.toFixed(1) ?? 'not sampled'} |\n\nThe throughput timeline is retained in result.json. Set --wait-for-persistence-drain to measure full drain time; the default ends at index readiness and records the persistence backlog.\n`
    report += `\nAcknowledged-record throughput while workers are actively harvesting (the ${result.memoryPolicy?.harvestingBeginsAtPercent}% of startup available-memory baseline): ${result.persistenceThroughput?.duringHarvest?.acknowledgedRecordsPerSecond?.toFixed(1) ?? 'not sampled'} records/s. This run uses ${result.perWorkerConcurrency} concurrent requests per worker (${result.workerCount * result.perWorkerConcurrency} total). Capacity admission is sampled separately from harvesting.\n`
    report += `\n## Storage accounting at in-memory index readiness\n\n${storageTables(result.persistenceWriteAccountingAtIndexReady ?? writeAccounting({}, {}))}\n## Storage accounting at workload end (before shutdown drain)\n\n${storageTables(result.persistenceWriteAccountingAtEnd ?? writeAccounting({}, {}))}`
    report += `\n\nCreate retries for memory-capacity responses: ${result.capacityRetries.attempts}. The requester retries the same operation every ${retryIntervalMs.toLocaleString()} ms after each rejection, with no jitter or exponential increase. DB admission remains closed until telemetry reaches ${result.capacityRetryPolicy.resumeBelowPercent ?? 'the configured resume threshold'}% or lower. Cumulative retry wait: ${result.capacityRetries.totalDelayMs.toLocaleString()} ms. Worker heartbeat and no-progress watchdogs only log warnings; the run continues until manually stopped or the workload completes.`
    if (result.status !== 'passed' && result.phaseSnapshots?.length) {
        const partial = result.phaseSnapshots.at(-1)
        const indexReadyReached = result.pendingIndexAtIndexReady !== undefined
        report += `\n\n## Latest saved ${indexReadyReached ? 'index-ready validation failure' : 'partial checkpoint'}\n\n${indexReadyReached ? 'Index-ready was reached, but post-run validation failed.' : 'The run stopped before index-ready.'} Latest checkpoint: ${partial.label} during ${partial.phase} at ${((partial.elapsedMs ?? 0) / 1000).toFixed(2)} seconds. Acknowledged creates: ${partial.acknowledgedRecords.toLocaleString()} of ${totalRecords.toLocaleString()}; pending index entries: ${partial.pendingIndexCount.toLocaleString()}; pending persistence entries: ${partial.pendingPersistenceCount.toLocaleString()}. Host memory used: ${partial.hostMemory?.max?.toFixed(2) ?? 'not sampled'}%; host CPU busy: ${partial.hostCpu?.busyPercent?.toFixed(2) ?? 'not sampled'}%. Per-worker queue and memory details are in phase-snapshots.json.`
    }
    await writeFile(resolve(output, 'report.md'), report)
    await writeFile(resolve(output, 'run-context.json'), `${JSON.stringify(runContext, null, 2)}\n`)
    console.log(JSON.stringify({ status: result.status, output, totalRecords, workerCount,
        createAndIndexMs: result.createAndIndexMs, failure: result.failure }))
}
