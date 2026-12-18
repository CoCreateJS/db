import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { init as initPersistence } from '../../../src/server/persistence/index.js'
import { benchmarkOrganizationId } from '../../fixtures/organizations.mjs'
import { createBenchmarkRecord } from '../../fixtures/lifecycle.mjs'
import { createRuntime } from '../../../test-support/runtime.mjs'
import { waitForIndex } from '../shared/wait-for-index.mjs'

const workerId = Number(process.env.BENCH_WORKER_ID)
const records = Number(process.env.BENCH_RECORDS_PER_WORKER ?? 5000)
const concurrency = Number(process.env.BENCH_DIRECT_CONCURRENCY ?? 2)
const outputDirectory = resolve(process.env.BENCH_OUTPUT_DIR)
const persistenceRoot = resolve(process.env.BENCH_PERSISTENCE_ROOT)
if (!Number.isSafeInteger(workerId) || workerId < 1) throw Error('BENCH_WORKER_ID must be a positive integer')
if (!Number.isSafeInteger(records) || records < 1) throw Error('BENCH_RECORDS_PER_WORKER must be positive')
if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw Error('BENCH_DIRECT_CONCURRENCY must be positive')
if (!process.env.BENCH_OUTPUT_DIR || !process.env.BENCH_PERSISTENCE_ROOT) throw Error('benchmark output and shared persistence paths are required')

const organizationId = benchmarkOrganizationId(workerId - 1)
const root = { organizationId, storage: 'bench', database: 'app', array: 'records' }
const outputFile = resolve(outputDirectory, `worker-${workerId}.json`)
const percentile = (values, p) => {
    const sorted = [...values].sort((a, b) => a - b)
    return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)]
}
const check = (response, label) => {
    assert.equal(response?.success, true, `${label}: ${response?.error?.join('; ') ?? 'request failed'}`)
    return response
}
const memoryUsage = () => {
    const memory = process.memoryUsage()
    return { rssBytes: memory.rss, heapUsedBytes: memory.heapUsed, externalBytes: memory.external }
}

async function measurePhase(name, requests, validate) {
    let next = 0
    const latencies = []
    const started = performance.now()
    await Promise.all(Array.from({ length: concurrency }, async () => {
        while (true) {
            const index = next++
            if (index >= requests.length) return
            const requestStarted = performance.now()
            const response = check(await runtime.execute({ ...requests[index], awaitIndex: false }), `${name} request ${index}`)
            latencies.push(performance.now() - requestStarted)
            validate(response, index)
        }
    }))
    const acknowledgementWallMs = performance.now() - started
    return {
        name, requests: requests.length, concurrency,
        acknowledgementWallMs,
        requestsPerSecond: requests.length * 1000 / acknowledgementWallMs,
        latencyMs: {
            count: latencies.length,
            mean: latencies.reduce((sum, value) => sum + value, 0) / latencies.length,
            p50: percentile(latencies, .50), p95: percentile(latencies, .95), p99: percentile(latencies, .99),
            max: Math.max(...latencies)
        },
        memoryAfter: memoryUsage(),
        pendingIndexAfterAcknowledgement: runtime.pendingIndexCount
    }
}

await mkdir(outputDirectory, { recursive: true })
await mkdir(persistenceRoot, { recursive: true })
const result = {
    status: 'running', workerId, organizationId, pid: process.pid,
    recordsPerWorker: records, concurrency, persistenceRoot,
    requestPath: 'direct runtime.execute; no worker IPC',
    awaitIndex: false,
    startedAt: new Date().toISOString(),
    baselineMemory: memoryUsage()
}
let runtime
try {
    const persistence = await initPersistence({ directory: persistenceRoot, workerId })
    runtime = await createRuntime(undefined, { persistence, size: 64 })
    const configured = check(await runtime.execute({ ...root, execute: 'array.create', array: {
        name: root.array, indexes: { rank: { type: 'number' } }
    }, awaitIndex: false }), 'configure rank index')
    result.rankIndexConfigured = configured.success

    // Seed and index the read fixture before timing. Timed mutations never wait for indexing.
    const seedStarted = performance.now()
    const seedRecords = Array.from({ length: records }, (_, rank) =>
        createBenchmarkRecord(rank, records, organizationId, { includeIdentity: false }))
    const fixtureHash = createHash('sha256').update(JSON.stringify(seedRecords)).digest('hex')
    const seedResponse = check(await runtime.execute({ ...root, execute: 'object.create', object: seedRecords, awaitIndex: false }), 'seed documents')
    assert.equal(seedResponse.object?.length, records, 'all seed records acknowledged')
    const seededUuids = seedResponse.object.map(value => value.uuid)
    assert.ok(seededUuids.every(uuid => typeof uuid === 'string' && uuid.length), 'DB returned seed UUIDs')
    result.setup = {
        recordsAcknowledged: seedResponse.object.length,
        fixtureGenerationMs: performance.now() - seedStarted,
        fixtureHash,
        indexAwaitedForQueryFixture: true,
        pendingIndexAfterSeedAcknowledgement: runtime.pendingIndexCount
    }
    const setupIndexStarted = performance.now()
    await waitForIndex(runtime, { timeoutMs: 1200000 })
    result.setup.indexReadyWaitMs = performance.now() - setupIndexStarted
    result.setup.pendingIndexAfterReady = runtime.pendingIndexCount

    const createRecords = Array.from({ length: records }, (_, index) => {
        const value = createBenchmarkRecord(records + index, records * 2, organizationId, { includeIdentity: false })
        value.group = 'crud-sample'
        return value
    })
    const createdUuids = new Array(records)
    const createPhase = await measurePhase('create', createRecords.map(object =>
        ({ ...root, execute: 'object.create', object })), (response, index) => {
        assert.equal(response.object?.length, 1)
        createdUuids[index] = response.object[0].uuid
        assert.ok(typeof createdUuids[index] === 'string' && createdUuids[index].length)
    })
    result.phases = [createPhase]
    result.createdUuidCount = new Set(createdUuids).size

    result.phases.push(await measurePhase('readByUuid', seededUuids.map(uuid =>
        ({ ...root, execute: 'object.read', object: { uuid } })), (response, index) =>
        assert.equal(response.object?.[0]?.uuid, seededUuids[index])))

    result.phases.push(await measurePhase('exactIndexedRead', seededUuids.map((_, rank) =>
        ({ ...root, execute: 'object.read', filter: { query: { rank }, limit: 1 } })), (response, rank) => {
        assert.equal(response.object?.length, 1)
        assert.equal(response.object[0].rank, rank)
    }))

    result.phases.push(await measurePhase('narrowRangeRead', seededUuids.map((_, rank) =>
        ({ ...root, execute: 'object.read', filter: { query: { rank: { $gte: rank, $lt: rank + 1 } }, limit: 1 } })), (response, rank) => {
        assert.equal(response.object?.length, 1)
        assert.equal(response.object[0].rank, rank)
    }))

    result.phases.push(await measurePhase('indexedGroupRead', seededUuids.map(() =>
        ({ ...root, execute: 'object.read', filter: { query: { group: 'group-3' }, limit: 1 } })), response => {
        assert.equal(response.object?.length, 1)
        assert.equal(response.object[0].group, 'group-3')
    }))

    result.phases.push(await measurePhase('update', seededUuids.map(uuid =>
        ({ ...root, execute: 'object.update', object: { uuid, '$inc.revision': 1 } })), response => {
        assert.equal(response.object?.length, 1)
        assert.equal(response.object[0].revision, 1)
    }))

    result.phases.push(await measurePhase('delete', seededUuids.map(uuid =>
        ({ ...root, execute: 'object.delete', object: { uuid } })), response =>
        assert.equal(response.object?.length, 1)))

    result.pendingIndexAtWorkloadEnd = runtime.pendingIndexCount
    result.memoryAtWorkloadEnd = memoryUsage()
    result.correctness = 'passed'
    result.status = 'passed'
} catch (error) {
    result.status = 'failed'
    result.failure = { message: error.message, stack: error.stack }
} finally {
    result.completedAt = new Date().toISOString()
    await writeFile(outputFile, JSON.stringify(result, null, 2) + '\n')
    if (runtime) {
        // Cleanup drains are deliberately outside every request timing.
        const drainStarted = performance.now()
        try {
            await waitForIndex(runtime, { timeoutMs: 1200000 })
            result.postMeasurementIndexDrainMs = performance.now() - drainStarted
            await runtime.persistence?.idle()
            result.postMeasurementIndexPending = runtime.pendingIndexCount
        } catch (error) { result.postMeasurementDrainError = error.message }
        try { await runtime.trees.close() } catch (error) { result.closeError = error.message }
        await writeFile(outputFile, JSON.stringify(result, null, 2) + '\n')
    }
}
process.stdout.write(JSON.stringify({ workerId, status: result.status, outputFile, phases: result.phases?.map(phase => ({
    name: phase.name, requests: phase.requests, requestsPerSecond: phase.requestsPerSecond,
    p50Ms: phase.latencyMs.p50, p95Ms: phase.latencyMs.p95, p99Ms: phase.latencyMs.p99
})) }) + '\n')
if (result.status !== 'passed') process.exitCode = 1
