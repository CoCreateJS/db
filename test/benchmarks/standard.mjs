import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { availableParallelism, cpus, freemem, release as osRelease, tmpdir, totalmem, version as osVersion } from 'node:os'
import { EventEmitter } from 'node:events'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { init as initPersistence } from '../../src/server/persistence/index.js'
import { nodeMemory } from './shared/node-memory.mjs'
import DB from '@cocreate/db'
import { defaultConfiguration } from '../../src/server/configuration.js'
import { databaseRuntimes } from '../../src/server/context.js'
import { waitForIndex as observeIndexQueue } from './shared/wait-for-index.mjs'
import { benchmarkUuid, createBenchmarkRecord, lifecycleRoot } from '../fixtures/lifecycle.mjs'
import { launch } from './shared/child-process.mjs'
import { createProgressReporter, expectedUuids, parseStandardSizes, STANDARD_SIZES, standardWorkloads } from './shared/workloads.mjs'

const waitForIndex = resource => observeIndexQueue(resource, { timeoutMs: Number(process.env.BENCH_INDEX_TIMEOUT_MS ?? 600000) })

const script = fileURLToPath(import.meta.url)
const root = resolve(dirname(script), '../..')
const percentile = (values, fraction) => {
    const sorted = [...values].sort((a, b) => a - b)
    return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)] ?? 0
}
const stats = (values, elapsedMs = undefined) => ({
    samples: values.length,
    minMs: Math.min(...values),
    maxMs: Math.max(...values),
    meanMs: values.reduce((sum, value) => sum + value, 0) / values.length,
    p50Ms: percentile(values, 0.50),
    p95Ms: percentile(values, 0.95),
    p99Ms: percentile(values, 0.99),
    ...(elapsedMs === undefined ? {} : { totalMs: elapsedMs, opsPerSecond: values.length / elapsedMs * 1000 })
})
const recordEnvironment = () => {
    let memoryLimitBytes
    for (const file of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
        try {
            const value = readFileSync(file).trim()
            if (value !== 'max' && Number.isFinite(Number(value))) memoryLimitBytes = Number(value)
            break
        } catch {}
    }
    return {
        date: new Date().toISOString(),
        node: process.version,
        platform: `${process.platform}-${process.arch}`,
        release: osRelease(),
        os: osVersion(),
        cpuModel: cpus()[0]?.model,
        cpuCount: availableParallelism(),
        totalMemoryBytes: totalmem(),
        freeMemoryBytesAtStart: freemem(),
        memoryLimitBytes,
        databaseVersion: JSON.parse(readFileSync(join(root, 'package.json'))).version,
        sourceRevision: gitRevision(),
        sourceWorkingTreeDirty: workingTreeDirty(),
        processModel: 'single in-process Node process; benchmark client and database share CPU/RSS',
        mode: 'adaptive',
        acknowledgement: 'memory',
        memoryPolicy: 'node-wide thresholds',
        persistence: 'external persistence not configured; local Warm persistence writes enabled',
        durability: 'local writes are queued after memory acknowledgement; persistence drain excluded from request timings',
        diskUsageBytes: null,
        diskIO: null
    }
}
function readFileSync(path) {
    return requireFs.readFileSync(path, 'utf8')
}
const requireFs = await import('node:fs')
function gitRevision() {
    try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim() }
    catch { return null }
}
function workingTreeDirty() {
    try { return execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim().length > 0 }
    catch { return null }
}
const { execFileSync } = await import('node:child_process')
const assertResponse = (response, label) => {
    if (!response || response.success === false)
        throw Error(`${label}: ${response?.error?.join('; ') ?? 'request failed'}`)
    return response
}
const uuidFor = benchmarkUuid
const memoryPolicy = { harvest: defaultConfiguration().harvest, capacity: defaultConfiguration().capacity }
const verifyIds = (response, expected, label) => {
    assertResponse(response, label)
    assert.deepEqual(response.object.map(value => value.uuid).sort(), [...expected].sort(), `${label} result ids`)
}
const measure = async (fn, validate, { warmups, samples }) => {
    const firstStart = performance.now()
    const first = await fn('first', 0)
    const firstOperationMs = performance.now() - firstStart
    validate(first)
    for (let i = 0; i < warmups; i++) validate(await fn('warmup', i))
    const values = []
    const start = performance.now()
    for (let i = 0; i < samples; i++) {
        const before = performance.now()
        const result = await fn('sample', i)
        values.push(performance.now() - before)
        validate(result)
    }
    const elapsedMs = performance.now() - start
    return { firstOperationMs, warmups, measured: stats(values, elapsedMs) }
}
const rootRead = (send, root, extra) => send({ ...root, execute: 'object.read', ...extra })

async function sustained(send, root, ids, { durationMs, concurrency, mode }) {
    const choose = sequence => ids[(sequence * 7919) % ids.length]
    const execute = async sequence => {
        const write = mode === 'write' || mode === 'mixed' && sequence % 2 === 1
        const request = write
            ? { ...root, execute: 'object.update', object: { uuid: choose(sequence), '$inc.revision': 1 } }
            : { ...root, execute: 'object.read', object: { uuid: choose(sequence) } }
        const before = performance.now()
        const response = await send(request)
        const elapsed = performance.now() - before
        assertResponse(response, `sustained ${mode}`)
        if (!write) assert.equal(response.object.length, 1)
        return elapsed
    }
    for (let i = 0; i < 10; i++) await execute(i)
    const cpuStart = process.cpuUsage()
    const start = performance.now()
    const deadline = start + durationMs
    const latencies = []
    const latencySampleLimit = 20_000
    let randomState = 0x6d2b79f5
    let sequence = 10
    let operations = 0
    while (performance.now() < deadline) {
        const count = Math.min(concurrency, Math.max(1, Math.ceil(deadline - performance.now())))
        const batch = await Promise.all(Array.from({ length: count }, () => execute(sequence++)))
        for (const latency of batch) {
            if (latencies.length < latencySampleLimit) latencies.push(latency)
            else {
                randomState = (Math.imul(randomState, 1664525) + 1013904223) >>> 0
                const index = randomState % operations
                if (index < latencySampleLimit) latencies[index] = latency
            }
        }
        operations += batch.length
    }
    const elapsedMs = performance.now() - start
    const cpu = process.cpuUsage(cpuStart)
    return {
        mode, concurrency, durationTargetMs: durationMs, operations, elapsedMs,
        opsPerSecond: operations / elapsedMs * 1000,
        latency: stats(latencies),
        latencyReservoirLimit: latencySampleLimit,
        cpuUsageUs: cpu,
        cpuUtilizationPercent: (cpu.user + cpu.system) / 1000 / elapsedMs * 100,
        memory: process.memoryUsage()
    }
}

async function runOne(size, runIndex, outputFile, { samples, warmups, sustainMs, concurrency }) {
    const environment = recordEnvironment()
    let databaseDirectory
    const phase = name => process.stdout.write(`BENCH_PROGRESS provider=cocreatedb run=${runIndex} phase=${name}\n`)
    const root = lifecycleRoot(size)
    const result = {
        status: 'running', benchmark: 'cocreatedb-standard-single-node-adaptive',
        benchmarkVersion: 1, fixture: 'shared lifecycle fixture v3', fixtureVersion: '3.0.0',
        runIndex, datasetSize: size, sampleCount: samples, warmupCount: warmups,
        sustainedDurationMs: sustainMs, concurrencyLevels: concurrency,
        environment, configuration: { seeds: 'default', indexSize: 64, chunkSize: 1000, indexing: 'queued and batched', mode: 'adaptive', acknowledgement: 'memory', memory: memoryPolicy, telemetry: 'host memory max converted against the DB startup available-memory baseline' },
        startedAt: new Date().toISOString()
    }
    const cpuStart = process.cpuUsage()
    const wallStart = performance.now()
    let db, tree, runtime, persistence
    let telemetryTimer
    try {
        const initStart = performance.now()
        databaseDirectory = await mkdtemp(join(tmpdir(), `cocreatedb-standard-${runIndex}-`))
        persistence = await initPersistence({ directory: databaseDirectory })
        const server = new EventEmitter()
        server.id = `benchmark-${runIndex}`
        server.isPrimary = true
        server.isWorker = true
        server.organizationId = root.organizationId
        db = await DB.init(server, { prompt: false, persistence,
            config: { seeds: defaultConfiguration().seeds, ...memoryPolicy, root: { length: 64 } } })
        assert.deepEqual(Object.keys(db).sort(), ['availableMemory', 'config', 'execute', 'getOrganization', 'getOrganizationId', 'organizations', 'persistence', 'trees'])
        runtime = databaseRuntimes.get(db) // Observation and process cleanup only; requests use the public API.
        result.configuration.entryPoint = 'DB.init -> db.execute -> tree.execute'
        const emitTelemetry = () => server.emit('telemetry', { data: {
            serverId: server.id,
            workerId: 0,
            timestamp: new Date().toISOString(),
            memory: nodeMemory()
        } })
        emitTelemetry()
        telemetryTimer = setInterval(emitTelemetry, 100)
        result.memoryPolicy = {
            scope: 'node startup available-memory baseline',
            configuration: { harvest: db.config.harvest, capacity: db.config.capacity },
            percentageBasis: 'percentage of available system memory captured once when the DB instance starts',
            availableMemoryAtDatabaseStartBytes: db.availableMemory,
            initialNodeUsedPercent: runtime.memory.nodeUsedPercent
        }
        result.initializationMs = performance.now() - initStart
        const send = request => db.execute(request)
        const idleMemory = process.memoryUsage()
        const readyStart = performance.now()
        assertResponse(await send({ ...root, execute: 'object.read', object: { uuid: 'readiness-probe' } }), 'database readiness')
        result.readiness = { readyMs: performance.now() - readyStart, ready: true }
        tree = await db.organizations.get(root.organizationId)
        assert.equal(typeof tree.db.execute, 'function')
        result.memory = { idle: idleMemory }

        const seed = {
            uuid: `seed-${runIndex}-${size}`, _id: `seed-${runIndex}-${size}`,
            rank: -1, group: 'seed', active: false, createdAt: '2020-01-01T00:00:00.000Z',
            profile: { team: 'seed', score: 0, location: { region: 'seed', verified: false } },
            tags: [], payload: 'seed', bulkDelete: false, revision: 0
        }
        const firstCreateStart = performance.now()
        const firstCreate = assertResponse(await send({ ...root, execute: 'object.create', object: seed }), 'first object create')
        tree = await runtime.trees.get(root.organizationId, firstCreate.object[0].parent)
        assert.equal(typeof tree.planner, 'function')
        result.firstObjectCreateMs = performance.now() - firstCreateStart
        assert.equal(firstCreate.object.length, 1)

        const hash = createHash('sha256')
        hash.update('[')
        let firstRecord = true
        let indexEntriesPerObject
        let firstBatch
        let createAcknowledgementMs = 0
        let fixtureGenerationMs = 0
        const createLifecycleStart = performance.now()
        const chunkSize = 1000
        const reportProgress = createProgressReporter('cocreatedb', size)
        for (let offset = 0; offset < size; offset += chunkSize) {
            const batch = []
            const end = Math.min(size, offset + chunkSize)
            const generationStart = performance.now()
            for (let rank = offset; rank < end; rank++) {
                const object = createBenchmarkRecord(rank, size, root.organizationId)
                if (!firstRecord) hash.update(',')
                hash.update(JSON.stringify(object))
                firstRecord = false
                batch.push(object)
            }
            firstBatch ??= batch
            fixtureGenerationMs += performance.now() - generationStart
            const createStart = performance.now()
            const response = assertResponse(await send({ ...root, execute: 'object.create', object: batch }), `bulk create ${offset}-${end}`)
            createAcknowledgementMs += performance.now() - createStart
            assert.equal(response.object.length, batch.length)
            reportProgress(end)
        }
        hash.update(']')
        const pendingAfterCreate = runtime.pendingIndexCount
        const indexDrainStart = performance.now()
        await waitForIndex(runtime)
        const indexDrainWaitMs = performance.now() - indexDrainStart
        const createAndIndexMs = performance.now() - createLifecycleStart
        result.pendingPersistenceAtIndexReady = null // Persistence internals are intentionally not exposed to the DB.
        result.createAndStorageMs = null
        indexEntriesPerObject = Object.keys(await firstBatch[0].getIndex()).length
        result.fixtureHash = hash.digest('hex')
        result.createAndIndexMs = createAndIndexMs
        result.createRecordsPerSecond = size / createAndIndexMs * 1000
        result.createAcknowledgementMs = createAcknowledgementMs
        result.fixtureGenerationMs = fixtureGenerationMs
        result.indexDrainWaitMs = indexDrainWaitMs
        result.indexCreationAndMaintenance = {
            mode: 'queued and batched',
            uuidMode: 'supplied',
            includedInCreateAndIndexMs: true,
            createAcknowledgementMs,
            fixtureGenerationMs,
            finalDrainWaitMs: indexDrainWaitMs,
            pendingAfterCreate
        }
        assert.equal(runtime.pendingIndexCount, 0, 'standard run must complete index maintenance before timing proceeds')
        const loadedMemory = process.memoryUsage()
        const peakRssBytes = process.resourceUsage().maxRSS * 1024
        result.memory.loaded = loadedMemory
        result.memory.peakRssBytes = peakRssBytes
        result.memory.incrementalRssBytes = loadedMemory.rss - idleMemory.rss
        result.memory.incrementalHeapBytes = loadedMemory.heapUsed - idleMemory.heapUsed
        result.memory.rssBytesPerObject = result.memory.incrementalRssBytes / size
        result.indexEntriesPerObject = indexEntriesPerObject ?? null
        phase('correctness-queries')

        const workload = standardWorkloads(size)
        const anyOrderOrIds = new Set(expectedUuids(size, workload.or.matches, size))
        const verifyOrSubset = response => {
            assertResponse(response, 'or')
            const ids = response.object.map(value => value.uuid)
            assert.equal(ids.length, 100, 'limited OR query result count')
            assert.equal(new Set(ids).size, ids.length, 'limited OR query has no duplicate leaves')
            assert.ok(ids.every(id => anyOrderOrIds.has(id)), 'limited OR query returns only matching leaves')
        }
        const queries = [
            { key: 'uuidRead', query: null, expected: [uuidFor(Math.floor(size / 2))] },
            { key: 'equality', query: { group: workload.equality.value }, expected: expectedUuids(size, workload.equality.matches) },
            { key: 'nestedEquality', query: { 'profile.team': workload.nestedEquality.value }, expected: expectedUuids(size, workload.nestedEquality.matches) },
            { key: 'numericRange', query: { rank: { $gte: workload.numericRange.lower, $lt: workload.numericRange.upper } }, expected: expectedUuids(size, workload.numericRange.matches) },
            { key: 'and', query: { $and: [{ group: workload.and.group }, { active: workload.and.active }] }, expected: expectedUuids(size, workload.and.matches) },
            { key: 'or', query: { $or: workload.or.groups.map(group => ({ group })) }, expected: expectedUuids(size, workload.or.matches), validate: verifyOrSubset }
        ]
        for (const item of queries) {
            const request = item.key === 'uuidRead'
                ? { ...root, execute: 'object.read', object: { uuid: item.expected[0] } }
                : { ...root, execute: 'object.read', filter: { query: item.query, limit: 100 } }
            if (item.validate) item.validate(await send(request))
            else verifyIds(await send(request), item.expected, `correctness ${item.key}`)
            phase(`correctness-${item.key}`)
        }

        result.operations = {}
        phase('uuid-read')
        result.operations.uuidRead = await measure(
            () => rootRead(send, root, { object: { uuid: uuidFor(Math.floor(size / 2)) } }),
            response => { assertResponse(response, 'UUID read'); assert.equal(response.object.length, 1) }, { warmups, samples })
        phase('uuid-read-done')
        for (const item of queries.slice(1)) {
            result.operations[item.key] = await measure(
                () => rootRead(send, root, { filter: { query: item.query, limit: 100 } }),
                response => item.validate ? item.validate(response) : verifyIds(response, item.expected, item.key), { warmups, samples })
            phase(`${item.key}-done`)
        }

        const createOffset = size + 1000 + runIndex * (warmups + samples + 100)
        let createRank = createOffset
        result.operations.singleCreate = await measure(async (stage, i) => {
            const rank = stage === 'first' ? createRank++ : createRank++
            return send({ ...root, execute: 'object.create', object: createBenchmarkRecord(rank, size, root.organizationId) })
        }, response => { assertResponse(response, 'single create'); assert.equal(response.object.length, 1) }, { warmups, samples })
        phase('single-create-done')

        const updateStart = Math.floor(size / 4)
        let updateRank = updateStart
        result.operations.singleKeyUpdate = await measure((stage, i) => {
            const rank = updateRank++
            return send({ ...root, execute: 'object.update', object: { uuid: uuidFor(rank), note: `note-${stage}-${i}` } })
        }, response => { assertResponse(response, 'single key update'); assert.equal(response.object.length, 1) }, { warmups, samples })
        phase('single-key-update-done')
        const indexedStart = Math.floor(size / 3)
        let indexedRank = indexedStart
        result.operations.indexedKeyUpdate = await measure((stage, i) => {
            const rank = indexedRank++
            return send({ ...root, execute: 'object.update', object: { uuid: uuidFor(rank), group: `updated-group-${stage}-${i}` } })
        }, response => { assertResponse(response, 'indexed key update'); assert.equal(response.object.length, 1) }, { warmups, samples })
        phase('indexed-key-update-done')
        result.operations.numericIncrement = await measure((stage, i) => {
            const rank = Math.floor(size / 2) + i
            return send({ ...root, execute: 'object.update', object: { uuid: uuidFor(rank), '$inc.revision': 1 } })
        }, response => { assertResponse(response, 'numeric increment'); assert.equal(response.object.length, 1) }, { warmups, samples })
        phase('numeric-increment-done')
        await waitForIndex(runtime)
        const indexedCheckRank = indexedStart + warmups + samples
        const indexedValue = `updated-group-sample-${samples - 1}`
        assert.equal((await rootRead(send, root, { filter: { query: { group: indexedValue }, limit: 1 } })).object[0]?.uuid, uuidFor(indexedCheckRank))

        const deleteOffset = size + 5000 + runIndex * (warmups + samples + 100)
        const deleteIds = []
        const deletePrep = []
        for (let i = 0; i < warmups + samples + 1; i++) {
            const record = createBenchmarkRecord(deleteOffset + i, size, root.organizationId)
            deleteIds.push(record.uuid)
            deletePrep.push(record)
        }
        assert.equal(assertResponse(await send({ ...root, execute: 'object.create', object: deletePrep }), 'delete prep').object.length, deletePrep.length)
        let deleteIndex = 0
        result.operations.singleDelete = await measure(() => {
            const uuid = deleteIds[deleteIndex++]
            return send({ ...root, execute: 'object.delete', object: { uuid } })
        }, response => { assertResponse(response, 'single delete'); assert.equal(response.object.length, 1) }, { warmups, samples })
        phase('single-delete-done')
        await waitForIndex(runtime)
        for (const uuid of deleteIds) assert.equal((await rootRead(send, root, { object: { uuid } })).object.length, 0)

        const deleteQuery = { bulkDelete: true }
        const expectedDelete = Math.min(size, 25)
        await waitForIndex(runtime)
        const deletePrecheck = await rootRead(send, root, { filter: { query: deleteQuery, limit: 0 } })
        assert.equal(deletePrecheck.object.length, expectedDelete)
        const deleteStart = performance.now()
        const deleted = assertResponse(await send({ ...root, execute: 'object.delete', filter: { query: deleteQuery, limit: 0 } }), 'filtered bulk delete')
        const filteredBulkDeleteMs = performance.now() - deleteStart
        assert.equal(deleted.object.length, expectedDelete)
        await waitForIndex(runtime)
        assert.equal((await rootRead(send, root, { filter: { query: deleteQuery, limit: 0 } })).object.length, 0)
        result.operations.filteredBulkDelete = { deleted: expectedDelete, elapsedMs: filteredBulkDeleteMs, opsPerSecond: expectedDelete / filteredBulkDeleteMs * 1000 }
        phase('filtered-delete-done')

        const sustainedIds = Array.from({ length: Math.min(size - expectedDelete, 10000) }, (_, i) => uuidFor(i))
        result.sustained = []
        for (const concurrencyLevel of concurrency) {
            for (const mode of ['read', 'write', 'mixed']) {
                result.sustained.push(await sustained(send, root, sustainedIds, { durationMs: sustainMs, concurrency: concurrencyLevel, mode }))
                phase(`sustained-${mode}-${concurrencyLevel}-done`)
            }
        }

        // Direct Tree API checks use a separate record after timed workloads;
        // the canonical fixture and measured operations stay unchanged.
        const direct = request => tree.execute({ ...root, ...request })
        const probe = createBenchmarkRecord(size + 10000000, size, root.organizationId)
        const createdDirect = assertResponse(await direct({ execute: 'object.create', object: probe }), 'direct Tree create')
        const probeUuid = createdDirect.object[0].uuid
        const updatedDirect = assertResponse(await direct({ execute: 'object.update', object: { uuid: probeUuid, '$inc.revision': 1 } }), 'direct Tree update')
        assert.equal(updatedDirect.object[0].revision, 1)
        const readDirect = assertResponse(await direct({ execute: 'object.read', object: { uuid: probeUuid } }), 'direct Tree read')
        assert.equal(readDirect.object[0].revision, 1)
        assertResponse(await direct({ execute: 'object.delete', object: { uuid: probeUuid } }), 'direct Tree delete')
        assert.equal(assertResponse(await direct({ execute: 'object.read', object: { uuid: probeUuid } }), 'direct Tree deleted read').object.length, 0)
        result.publicApiChecks = { thinDB: 'passed', organizationTree: 'passed', directTreeCRUD: 'passed', timing: 'direct Tree probes are outside operation latency and create/index measurements' }
        phase('public-api-checked')

        result.cpuUsageUs = process.cpuUsage(cpuStart)
        result.totalElapsedMs = performance.now() - wallStart
        result.cpuUtilizationPercent = (result.cpuUsageUs.user + result.cpuUsageUs.system) / 1000 / result.totalElapsedMs * 100
        result.memory.final = process.memoryUsage()
        result.memory.peakRssBytes = Math.max(result.memory.peakRssBytes, process.resourceUsage().maxRSS * 1024)
        result.completedAt = new Date().toISOString()
        result.status = 'passed'
        clearInterval(telemetryTimer)
        telemetryTimer = undefined
        await waitForIndex(runtime)
        await runtime.trees.close()
        await runtime.persistence?.idle()
        persistence = undefined
        db = undefined
        result.memoryPolicy.telemetry = {
            nodeUsedPercent: runtime.memory.nodeUsedPercent,
            peakNodeUsedPercent: runtime.memory.peakNodeUsedPercent,
            harvesting: runtime.memory.harvesting,
            harvestCycles: runtime.memory.harvestCycles,
            treesHarvested: runtime.memory.treesHarvested
        }
        await writeFile(outputFile, `${JSON.stringify(result, null, 2)}\n`)
        return result
    } catch (error) {
        result.status = 'failed'
        result.failure = { name: error.name, message: error.message, stack: error.stack }
        result.completedAt = new Date().toISOString()
        result.totalElapsedMs = performance.now() - wallStart
        result.cpuUsageUs = process.cpuUsage(cpuStart)
        await writeFile(outputFile, `${JSON.stringify(result, null, 2)}\n`)
        return result
    } finally {
        clearInterval(telemetryTimer)
        let drained = !persistence
        try {
            if (db) {
                await db.trees.close()
                await db.persistence?.idle()
            }
            else if (persistence) await persistence.idle()
            drained = true
            const diskFiles = databaseDirectory
                ? await readdir(databaseDirectory, { recursive: true, withFileTypes: true })
                : []
            result.persistenceDrain = {
                adapter: '../../src/server/persistence/index.js',
                closed: true,
                filesOnDiskAfterDrain: diskFiles.filter(entry => entry.isFile()).length
            }
            await writeFile(outputFile, `${JSON.stringify(result, null, 2)}\n`)
        } catch (error) {
            result.status = 'failed'
            result.persistenceShutdownError = error.message
            result.persistenceDrainConfirmed = false // Persistence failed to confirm its close boundary.
            result.persistenceDirectoryRetained = databaseDirectory
            await writeFile(outputFile, `${JSON.stringify(result, null, 2)}\n`)
        }
        if (databaseDirectory && drained) await rm(databaseDirectory, { recursive: true, force: true })
    }
}

async function orchestrate() {
    const sizes = parseStandardSizes(process.argv[2])
    const runs = Number(process.env.BENCH_RUNS ?? 5)
    const samples = Math.max(40, Number(process.env.BENCH_SAMPLES ?? 40))
    const warmups = Math.max(10, Number(process.env.BENCH_WARMUPS ?? 10))
    const sustainMs = Math.max(1000, Number(process.env.BENCH_SUSTAIN_MS ?? 5000))
    const concurrency = (process.env.BENCH_CONCURRENCY ?? '1,8').split(',').map(Number)
    const startedAt = new Date()
    const runId = startedAt.toISOString().replaceAll(':', '-')
    const outputDirectory = resolve(process.env.BENCH_OUTPUT_DIR ?? join(root, 'test/benchmarks/providers/cocreatedb/results', `standard-${runId}`))
    await mkdir(outputDirectory, { recursive: true })
    const manifest = {
        suite: 'CoCreateDB standard single-node benchmark v2', runId,
        startedAt: startedAt.toISOString(), sizes, independentRunsRequested: runs,
        sampleCount: samples, warmupCount: warmups, sustainedDurationMs: sustainMs,
        concurrencyLevels: concurrency, results: [],
        stallTimeoutMs: Number(process.env.BENCH_STALL_MS ?? 10 * 60 * 1000),
        configuration: { mode: 'adaptive', acknowledgement: 'memory', memory: memoryPolicy, indexing: 'queued and batched', entryPoint: 'DB.init -> db.execute -> tree.execute' },
        legacyCompatibility: { status: 'not-run', fixture: 'lifecycle fixture v2', runs: [] }
    }
    let stopLargerSizes = false
    for (const size of sizes) {
        if (stopLargerSizes) {
            manifest.results.push({ size, status: 'not-attempted', reason: 'A preceding larger-than-baseline dataset failed under the recorded resource conditions.' })
            continue
        }
        let stopThisSize = false
        for (let runIndex = 1; runIndex <= runs; runIndex++) {
            const path = join(outputDirectory, `size-${size}-run-${String(runIndex).padStart(2, '0')}.json`)
            if (stopThisSize) {
                const skipped = { status: 'not-attempted', runIndex, datasetSize: size, reason: 'A preceding independent run for this size failed.' }
                await writeFile(path, `${JSON.stringify(skipped, null, 2)}\n`)
                manifest.results.push({ ...skipped, file: basename(path) })
                continue
            }
            const childResult = await launch([script, '--child', String(size), String(runIndex), path], { cwd: root, env: { ...process.env,
                BENCH_SAMPLES: String(samples), BENCH_WARMUPS: String(warmups),
                BENCH_SUSTAIN_MS: String(sustainMs), BENCH_CONCURRENCY: concurrency.join(',')
            } })
            let raw
            try { raw = JSON.parse(await readFile(path, 'utf8')) } catch {}
            const status = childResult.code === 0 && raw?.status === 'passed' ? 'passed' : 'failed'
            if (!raw) {
                const failureMessage = /heap out of memory|JavaScript heap out of memory/i.test(childResult.stderr)
                    ? 'Node.js JavaScript heap out of memory'
                    : childResult.stalled ? `Benchmark made no progress for ${childResult.stallTimeoutMs} ms`
                        : 'Benchmark subprocess exited before writing results'
                raw = {
                    status, datasetSize: size, runIndex, startedAt: new Date().toISOString(),
                    environment: recordEnvironment(),
                    failure: { message: failureMessage, exitCode: childResult.code, signal: childResult.signal, stderr: childResult.stderr },
                    stdout: childResult.stdout.slice(-2000)
                }
                await writeFile(path, `${JSON.stringify(raw, null, 2)}\n`)
            } else if (status === 'failed') {
                raw.subprocess = { exitCode: childResult.code, signal: childResult.signal, stderr: childResult.stderr.slice(-2000) }
                await writeFile(path, `${JSON.stringify(raw, null, 2)}\n`)
            }
            manifest.results.push({ size, runIndex, status, file: basename(path), elapsedMs: raw.totalElapsedMs, failure: raw.failure })
            console.log(`size=${size} run=${runIndex}/${runs} status=${status}${raw.failure ? ` reason=${raw.failure.message}` : ` create+index=${raw.createAndIndexMs.toFixed(2)}ms`}`)
            if (status === 'failed') {
                stopThisSize = true
                const failureText = `${raw.failure?.message ?? ''}\n${childResult.stderr}`
                stopLargerSizes = childResult.signal === 'SIGKILL' || /heap|memory|allocation|out of memory/i.test(failureText)
            }
        }
    }
    {
        const legacyCount = Math.max(0, Number(process.env.BENCH_LEGACY_RUNS ?? 0))
        if (legacyCount > 0) {
        const legacyDirectory = join(outputDirectory, 'legacy-v2')
        await mkdir(legacyDirectory, { recursive: true })
        manifest.legacyCompatibility.requestedRuns = legacyCount
        for (let runIndex = 1; runIndex <= legacyCount; runIndex++) {
            const runDirectory = join(legacyDirectory, `run-${String(runIndex).padStart(2, '0')}`)
            await mkdir(runDirectory, { recursive: true })
            const childResult = await launch([join(root, 'test/benchmarks/lifecycle.mjs'), '1000'], { cwd: root, env: {
                BENCH_SAMPLES: String(samples), BENCH_OUTPUT_DIR: runDirectory
            } })
            const files = (await readdir(runDirectory)).filter(file => file.endsWith('.json'))
            const raw = files.length === 1 ? JSON.parse(await readFile(join(runDirectory, files[0]), 'utf8')) : undefined
            const status = childResult.code === 0 && raw?.sizes?.[0]?.fixtureHash ? 'passed' : 'failed'
            manifest.legacyCompatibility.runs.push({
                runIndex, status, file: files[0] ? `legacy-v2/run-${String(runIndex).padStart(2, '0')}/${files[0]}` : null,
                fixtureHash: raw?.sizes?.[0]?.fixtureHash,
                failure: status === 'failed' ? { exitCode: childResult.code, signal: childResult.signal, stderr: childResult.stderr.slice(-2000) } : undefined
            })
        }
        manifest.legacyCompatibility.status = manifest.legacyCompatibility.runs.every(run => run.status === 'passed') ? 'passed' : 'partial'
        }
    }
    const complete = manifest.results.filter(run => run.status === 'passed').length
    const failed = manifest.results.filter(run => run.status === 'failed').length
    manifest.completedAt = new Date().toISOString()
    manifest.summary = { successfulRuns: complete, failedRuns: failed, notAttempted: manifest.results.filter(run => run.status === 'not-attempted').length }
    await writeFile(join(outputDirectory, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    console.log(`manifest=${join(outputDirectory, 'manifest.json')}`)
    console.log(`successful=${complete} failed=${failed} notAttempted=${manifest.summary.notAttempted}`)
}

if (process.argv[2] === '--child') {
    const size = Number(process.argv[3]), runIndex = Number(process.argv[4]), outputFile = resolve(process.argv[5])
    const settings = {
        samples: Math.max(40, Number(process.env.BENCH_SAMPLES ?? 40)),
        warmups: Math.max(10, Number(process.env.BENCH_WARMUPS ?? 10)),
        sustainMs: Math.max(1000, Number(process.env.BENCH_SUSTAIN_MS ?? 5000)),
        concurrency: (process.env.BENCH_CONCURRENCY ?? '1,8').split(',').map(Number)
    }
    const result = await runOne(size, runIndex, outputFile, settings)
    if (result.status !== 'passed') process.exitCode = 1
} else {
    await orchestrate()
}
