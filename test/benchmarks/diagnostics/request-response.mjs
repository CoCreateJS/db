import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import Disk from '../../../src/server/persistence/server.js'
import { createRuntime } from '../../../test-support/runtime.mjs'
import { createBenchmarkRecord } from '../../fixtures/lifecycle.mjs'
import { benchmarkOrganizationId } from '../../fixtures/organizations.mjs'

const script = fileURLToPath(import.meta.url)
const repo = resolve(dirname(script), '../../..')
const resultRoot = resolve(repo, 'test/benchmarks/providers/cocreatedb/results')
const operationsArgument = process.argv.find(item => item.startsWith('--operations='))?.slice('--operations='.length)
const operations = operationsArgument ? operationsArgument.split(',') :
    process.argv.includes('--create-only') ? ['create'] : ['create', 'read', 'update', 'delete']
if (!operations.length || operations.some(operation => !['create', 'read', 'update', 'delete'].includes(operation)) || new Set(operations).size !== operations.length)
    throw new Error('--operations must be a unique comma-separated list of create,read,update,delete')
const sampleLimit = 2048

function argument(name, fallback) {
    const value = process.argv.find(item => item.startsWith(`--${name}=`))?.split('=')[1]
    return value === undefined ? fallback : Number(value)
}

function stringArgument(name, fallback) {
    return process.argv.find(item => item.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback
}

function percentile(values, ratio) {
    const sorted = [...values].sort((a, b) => a - b)
    return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)] ?? 0
}

function createCollector(limit = sampleLimit) {
    let count = 0, sum = 0, min = Infinity, max = -Infinity
    const sample = []
    return {
        add(value) {
            count++
            sum += value
            min = Math.min(min, value)
            max = Math.max(max, value)
            if (sample.length < limit) sample.push(value)
            else {
                const index = Math.floor(Math.random() * count)
                if (index < limit) sample[index] = value
            }
        },
        summary() {
            return {
                count,
                meanMs: sum / count,
                p50Ms: percentile(sample, 0.50),
                p95Ms: percentile(sample, 0.95),
                p99Ms: percentile(sample, 0.99),
                minMs: count ? min : 0,
                maxMs: count ? max : 0,
                quantileMethod: 'uniform reservoir sample; approximate',
                quantileSampleCount: sample.length,
                requestResponseDurationMs: sum,
                latencySampleMs: sample
            }
        }
    }
}

function createTrackedPersistence(adapter) {
    const calls = Object.create(null)
    const record = (key, started, failed = false) => {
        const stats = calls[key] ??= { calls: 0, returned: 0, failed: 0, elapsedMs: 0, maxMs: 0 }
        const elapsedMs = performance.now() - started
        stats.calls++
        stats.returned++
        stats.failed += Number(failed)
        stats.elapsedMs += elapsedMs
        stats.maxMs = Math.max(stats.maxMs, elapsedMs)
    }
    return {
        calls,
        resource: {
            queue: adapter.queue,
            execute(request) {
                const key = `${request.operation}.${request.kind ?? 'unknown'}`
                const started = performance.now()
                let result
                try { result = adapter.execute(request) }
                catch (error) { record(key, started, true); throw error }
                if (result && typeof result.then === 'function')
                    return result.then(value => { record(key, started); return value }, error => { record(key, started, true); throw error })
                record(key, started)
                return result
            }
        }
    }
}

function createDiskIOCollector() {
    const operations = Object.create(null)
    return {
        add(event) {
            const key = `${event.operation}.${event.kind ?? 'unknown'}`
            const stats = operations[key] ??= { started: 0, completed: 0, inFlight: 0, succeeded: 0, failed: 0, notFound: 0, elapsedMs: 0, maxMs: 0, bytes: 0 }
            if (event.phase === 'start') {
                stats.started++
                stats.inFlight++
                return
            }
            stats.completed++
            stats.inFlight--
            stats.succeeded += Number(event.success)
            stats.notFound += Number(!event.success && ['ENOENT', 'NotFound'].includes(event.errorCode))
            stats.failed += Number(!event.success && !['ENOENT', 'NotFound'].includes(event.errorCode))
            stats.elapsedMs += event.elapsedMs
            stats.maxMs = Math.max(stats.maxMs, event.elapsedMs)
            stats.bytes += event.bytes ?? 0
        },
        summary() { return structuredClone(operations) }
    }
}

function createBucketFetch(fetch, io) {
    return async (input, init = {}) => {
        const operation = (init.method ?? 'GET').toLowerCase()
        const started = performance.now()
        io.add({ operation, kind: 'bucket-object', phase: 'start' })
        try {
            const response = await fetch(input, init)
            io.add({ operation, kind: 'bucket-object', phase: 'complete', success: response.ok,
                errorCode: response.status === 404 ? 'NotFound' : undefined,
                elapsedMs: performance.now() - started,
                bytes: Number(response.headers.get('content-length')) || 0 })
            return response
        } catch (error) {
            io.add({ operation, kind: 'bucket-object', phase: 'complete', success: false,
                errorCode: error.code ?? error.name, elapsedMs: performance.now() - started, bytes: 0 })
            throw error
        }
    }
}

function pooledSummary(stats) {
    const count = stats.reduce((sum, item) => sum + item.count, 0)
    const sumMs = stats.reduce((sum, item) => sum + item.requestResponseDurationMs, 0)
    const samples = stats.flatMap(item => item.latencySampleMs)
    return {
        count,
        meanMs: sumMs / count,
        p50Ms: percentile(samples, 0.50),
        p95Ms: percentile(samples, 0.95),
        p99Ms: percentile(samples, 0.99),
        minMs: Math.min(...stats.map(item => item.minMs)),
        maxMs: Math.max(...stats.map(item => item.maxMs)),
        quantileMethod: 'uniform reservoir sample; approximate',
        quantileSampleCount: samples.length,
        requestResponseDurationMs: sumMs,
        // The DB processes run concurrently. Use the slower instance's summed
        // request/response time as the aggregate interval, not both sums added.
        acknowledgedThroughputOpsPerSecond: count / (Math.max(...stats.map(item => item.requestResponseDurationMs)) / 1000)
    }
}

async function runInstance(instance, outputPath, totalRecords, instanceCount, persistenceRoot, persistenceKind, persistenceBucket, persistencePrefix, persistenceRegion) {
    const recordsPerInstance = totalRecords / instanceCount
    const deleteCount = argument('delete-count', recordsPerInstance)
    if (!Number.isSafeInteger(deleteCount) || deleteCount < 0 || deleteCount > recordsPerInstance)
        throw new Error('--delete-count must be an integer between zero and records per instance')
    const organizationId = stringArgument('organization-id', benchmarkOrganizationId(instance))
    const root = { organizationId: organizationId, storage: 'bench', database: 'app', array: 'records' }
    const collectors = Object.fromEntries(operations.map(operation => [operation, createCollector()]))
    const diskIO = createDiskIOCollector()
    // Keep only IDs, not response objects, so generated-ID creates can be used
    // by the later read/update/delete phases without retaining the dataset.
    const createdUuids = new Array(recordsPerInstance)
    const adapter = persistenceKind === 'disabled' ? undefined : await Disk.init({ directory: persistenceRoot,
        onIO: event => diskIO.add(event),
        ...(persistenceKind === 's3' ? { bucket: { bucket: persistenceBucket, region: persistenceRegion,
            prefix: persistencePrefix, fetch: createBucketFetch(globalThis.fetch, diskIO),
            onError(error) { process.stderr.write(`Bucket persistence error: ${error.status ?? error.code ?? error.name}\n`) } } } : {}) })
    const trackedPersistence = adapter ? createTrackedPersistence(adapter) : undefined
    const db = await createRuntime(undefined, { prompt: false,
        persistence: trackedPersistence?.resource ?? false, mode: 'adaptive',
        config: { root: { length: 64 } } })
    const cpuStarted = process.cpuUsage()
    const memoryAtStart = process.memoryUsage()
    const started = performance.now()
    const operationLoopMs = Object.create(null)
    const phaseSnapshots = []
    let currentOperation = 'create'
    let currentCompleted = 0
    let phase = 'crud'
    const progressPath = outputPath.replace(/\.json$/, '.progress.json')
    const writeProgress = async () => {
        const operationsCompleted = Object.fromEntries(operations.map(operation => [operation, collectors[operation].summary()]))
        await writeFile(progressPath, JSON.stringify({
            status: 'running', instance: instance + 1, organizationId, records: recordsPerInstance,
            phase, currentOperation, currentCompleted, elapsedMs: performance.now() - started,
            operations: operationsCompleted,
            phaseSnapshots,
            indexBacklog: db.pendingIndexCount,
            persistenceBacklog: db.pendingPersistenceCount,
            diskQueueGroups: Object.keys(adapter?.queue ?? {}).length,
            persistenceCalls: trackedPersistence?.calls ?? {},
            diskIO: diskIO.summary()
        }))
    }
    try {
        const sendMeasured = async (operation, request) => {
            const before = performance.now()
            const response = await db.execute(request)
            const elapsed = performance.now() - before
            if (response?.success !== true)
                throw new Error(`${operation} failed: ${JSON.stringify(response?.error ?? response)}`)
            collectors[operation].add(elapsed)
            return response
        }
        const drainPhase = async (operation, requestElapsedMs) => {
            const before = {
                indexBacklog: db.pendingIndexCount,
                persistenceBacklog: db.pendingPersistenceCount,
                diskQueueGroups: Object.keys(adapter?.queue ?? {}).length,
                diskIO: diskIO.summary()
            }
            phase = `${operation}-index-drain`
            const indexStarted = performance.now()
            let lastProgress = indexStarted
            await writeProgress()
            while (db.pendingIndexCount) {
                await new Promise(resolve => setTimeout(resolve, 100))
                if (performance.now() - lastProgress >= 1000) {
                    await writeProgress()
                    lastProgress = performance.now()
                }
            }
            const indexDrainMs = performance.now() - indexStarted
            const atIndexEnd = {
                indexBacklog: db.pendingIndexCount,
                persistenceBacklog: db.pendingPersistenceCount,
                diskQueueGroups: Object.keys(adapter?.queue ?? {}).length,
                diskIO: diskIO.summary()
            }
            phase = `${operation}-disk-drain`
            const diskStarted = performance.now()
            let diskDrainError
            if (adapter?.idle) {
                let lastDiskProgress = performance.now()
                for (;;) {
                    while (db.pendingPersistenceCount || Object.keys(adapter.queue ?? {}).length) {
                        await new Promise(resolve => setTimeout(resolve, 100))
                        if (performance.now() - lastDiskProgress >= 1000) {
                            await writeProgress()
                            lastDiskProgress = performance.now()
                        }
                    }
                    try { await adapter.idle() }
                    catch (error) { diskDrainError = error }
                    if (!db.pendingPersistenceCount && !Object.keys(adapter.queue ?? {}).length) break
                    if (diskDrainError) break
                }
            }
            const diskDrainMs = performance.now() - diskStarted
            const after = {
                persistenceBacklog: db.pendingPersistenceCount,
                diskQueueGroups: Object.keys(adapter?.queue ?? {}).length,
                diskErrors: adapter?.errors?.size ?? 0,
                diskIO: diskIO.summary()
            }
            const snapshot = { operation, requestElapsedMs, before, indexDrainMs, atIndexEnd, diskDrainMs, after,
                ...(diskDrainError ? { diskDrainError: { name: diskDrainError.name, code: diskDrainError.code, message: diskDrainError.message } } : {}) }
            phaseSnapshots.push(snapshot)
            phase = `${operation}-complete`
            await writeProgress()
            return snapshot
        }

        for (const operation of operations) {
            currentOperation = operation
            currentCompleted = 0
            const operationStarted = performance.now()
            const operationCount = operation === 'delete' ? deleteCount : recordsPerInstance
            for (let rank = 0; rank < operationCount; rank++) {
                let request
                if (operation === 'create') {
                    // Generate the fixture outside the timed db.execute() call.
                    const object = createBenchmarkRecord(rank, recordsPerInstance, organizationId,
                        { includeIdentity: false })
                    request = { ...root, execute: 'object.create', object }
                } else {
                    const uuid = createdUuids[rank]
                    request = operation === 'read'
                        ? { ...root, execute: 'object.read', object: { uuid } }
                        : operation === 'update'
                            ? { ...root, execute: 'object.update', object: { uuid, '$inc.revision': 1 } }
                            : { ...root, execute: 'object.delete', object: { uuid } }
                }
                const response = await sendMeasured(operation, request)
                assert.equal(response.object?.length, 1, `${operation} ${rank} did not affect one object`)
                if (operation === 'create') {
                    assert.equal(typeof response.object[0]?.uuid, 'string', `create ${rank} did not return a generated UUID`)
                    createdUuids[rank] = response.object[0].uuid
                }
                currentCompleted = rank + 1
                if ((rank + 1) % 5_000 === 0) {
                    await writeProgress()
                    process.stdout.write(`BENCH_PROGRESS instance=${instance + 1} ${operation}=${rank + 1}/${recordsPerInstance}\n`)
                }
            }
            operationLoopMs[operation] = performance.now() - operationStarted
            if (['create', 'update', 'delete'].includes(operation))
                await drainPhase(operation, operationLoopMs[operation])
        }

        const crudElapsedMs = Object.values(operationLoopMs).reduce((sum, elapsed) => sum + elapsed, 0)
        const perOperation = Object.fromEntries(operations.map(operation => [operation, collectors[operation].summary()]))
        const totalAcknowledgedRequests = operations.reduce((sum, operation) => sum + perOperation[operation].count, 0)
        const persistenceCallsAtCrudEnd = structuredClone(trackedPersistence?.calls ?? {})
        const elapsedThroughDiskMs = performance.now() - started
        const diskQueueGroupsAtDiskEnd = Object.keys(adapter?.queue ?? {}).length
        const persistenceBacklogAtDiskEnd = db.pendingPersistenceCount
        const diskErrorsAtDiskEnd = adapter?.errors?.size ?? 0
        const diskIOAtDiskEnd = diskIO.summary()
        const indexDrainMs = phaseSnapshots.reduce((sum, item) => sum + item.indexDrainMs, 0)
        const diskDrainMs = phaseSnapshots.reduce((sum, item) => sum + item.diskDrainMs, 0)
        const diskDrainError = phaseSnapshots.find(item => item.diskDrainError)?.diskDrainError
        const finalPhase = phaseSnapshots.at(-1)
        const cpuUsageUs = process.cpuUsage(cpuStarted)
        const memoryAtEnd = process.memoryUsage()
        const peakRssBytes = process.resourceUsage().maxRSS * (process.platform === 'darwin' ? 1 : 1024)
        const result = {
            instance: instance + 1,
            organizationId,
            records: recordsPerInstance,
            totalAcknowledgedRequests,
            failedRequests: 0,
            crudElapsedMs,
            crudThroughputOpsPerSecond: totalAcknowledgedRequests / (crudElapsedMs / 1000),
            indexBacklogAtCrudEnd: finalPhase?.before.indexBacklog ?? 0,
            persistenceBacklogAtCrudEnd: finalPhase?.before.persistenceBacklog ?? 0,
            diskQueueGroupsAtCrudEnd: finalPhase?.before.diskQueueGroups ?? 0,
            indexDrainMs,
            indexBacklogAtIndexEnd: finalPhase?.atIndexEnd.indexBacklog ?? 0,
            persistenceBacklogAtIndexEnd: finalPhase?.atIndexEnd.persistenceBacklog ?? 0,
            diskQueueGroupsAtIndexEnd: finalPhase?.atIndexEnd.diskQueueGroups ?? 0,
            diskIOAtIndexEnd: finalPhase?.atIndexEnd.diskIO ?? {},
            diskDrainMs,
            diskQueueGroupsAtDiskEnd,
            persistenceBacklogAtDiskEnd,
            diskErrorsAtDiskEnd,
            cpuUsageUs,
            cpuUtilizationPercent: (cpuUsageUs.user + cpuUsageUs.system) / 1000 / elapsedThroughDiskMs * 100,
            memoryAtStart,
            memoryAtEnd,
            peakRssBytes,
            diskDrainError: diskDrainError ? { name: diskDrainError.name, code: diskDrainError.code, message: diskDrainError.message } : null,
            diskIOAtDiskEnd,
            phaseSnapshots,
            operationLoopMs,
            elapsedThroughDiskMs,
            status: diskErrorsAtDiskEnd || diskDrainError ? 'disk-errors' : 'passed',
            persistenceCallsAtCrudEnd,
            operations: perOperation,
            persistence: persistenceKind === 'disabled' ? 'disabled' : persistenceKind === 's3' ? 'Local persistence with Bucket mirroring' : `${persistenceKind} local persistence`,
            persistenceRoot: persistenceKind === 'disabled' ? null : persistenceRoot,
            persistenceBucket: persistenceKind === 's3' ? persistenceBucket : null,
            persistencePrefix: persistenceKind === 's3' ? persistencePrefix : null,
            timingBoundary: 'each local db.execute CRUD call; no IPC',
            ioCompletionMeaning: persistenceKind === 's3'
                ? 'Disk and Bucket queues resolved; this is not an independent remote read-after-write durability audit.'
                : 'Local persistence file operations returned successfully and idle() resolved; this is not an fsync durability guarantee.'
        }
        await writeFile(outputPath, JSON.stringify(result, null, 2))
        await unlink(progressPath).catch(() => {})
    } finally {
        await db.persistence?.close()
        await db.trees.close()
    }
}

if (process.argv[2] === '--instance') {
    await runInstance(Number(process.argv[3]), process.argv[4], argument('total-records', 100_000),
        argument('instances', 2), stringArgument('persistence-root', ''), stringArgument('persistence-kind', 'local-disk').toLowerCase(),
        stringArgument('persistence-bucket', ''), stringArgument('persistence-prefix', ''), stringArgument('persistence-region', 'us-east-1'))
} else {
    const totalRecords = argument('total-records', 100_000)
    const instanceCount = argument('instances', 2)
    if (!Number.isSafeInteger(totalRecords) || totalRecords < 1 || !Number.isSafeInteger(instanceCount) || instanceCount < 1 || totalRecords % instanceCount)
        throw new Error('--total-records must be divisible by a positive --instances value')
    const recordsPerInstance = totalRecords / instanceCount
    const deleteCount = argument('delete-count', recordsPerInstance)
    if (!Number.isSafeInteger(deleteCount) || deleteCount < 0 || deleteCount > recordsPerInstance)
        throw new Error('--delete-count must be an integer between zero and records per instance')
    const stamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-')
    const persistenceKind = stringArgument('persistence-kind', 'local-disk').toLowerCase()
    const defaultPersistenceBase = persistenceKind === 'nfs'
        ? '/mnt/efs/db/CoCreateDB/benchmarks'
        : '/home/ubuntu/.cocreate/db/benchmarks/CoCreateDB'
    const persistenceRootsArgument = stringArgument('persistence-roots', '')
    const persistenceRootArgument = stringArgument('persistence-root', '')
    const persistenceBucketsArgument = stringArgument('persistence-buckets', '')
    const organizationIdsArgument = stringArgument('organization-ids', '')
    const organizationIds = organizationIdsArgument
        ? organizationIdsArgument.split(',').map(value => value.trim())
        : Array.from({ length: instanceCount }, (_, instance) => benchmarkOrganizationId(instance))
    if (organizationIds.length !== instanceCount || organizationIds.some(value => !value) ||
        new Set(organizationIds).size !== organizationIds.length)
        throw new Error(`Expected ${instanceCount} unique, non-empty --organization-ids values`)
    const persistenceRegion = stringArgument('persistence-region', 'us-east-1')
    const persistenceBuckets = persistenceBucketsArgument ? persistenceBucketsArgument.split(',').map(bucket => bucket.trim()) : []
    if (persistenceKind === 's3' && persistenceBuckets.length !== instanceCount)
        throw new Error(`Expected ${instanceCount} comma-separated --persistence-buckets values for S3`)
    if (persistenceRootsArgument && persistenceRootArgument)
        throw new Error('Use either --persistence-root or --persistence-roots, not both')
    const persistenceRoots = persistenceKind === 'disabled' ? [] : persistenceRootsArgument
        ? persistenceRootsArgument.split(',').map(root => resolve(root))
        : Array(instanceCount).fill(resolve(persistenceRootArgument || defaultPersistenceBase,
            `request-response-crud-${totalRecords}-${instanceCount}x-${stamp}`))
    if (persistenceKind !== 'disabled' && persistenceRoots.length !== instanceCount)
        throw new Error(`Expected ${instanceCount} comma-separated --persistence-roots paths`)
    const uniquePersistenceRoots = [...new Set(persistenceRoots)]
    const persistenceRoot = uniquePersistenceRoots.length === 1 ? uniquePersistenceRoots[0] : null
    const runLabel = `${persistenceKind}-generated-id${operations.length === 1 ? '-create-only' : ''}`
    const resultDirectory = resolve(resultRoot, `request-response-crud-${runLabel}-${totalRecords}-${instanceCount}x-${stamp}`)
    await mkdir(resultDirectory, { recursive: true })
    if (persistenceKind !== 'disabled')
        await Promise.all(persistenceRoots.map(root => mkdir(root, { recursive: true })))
    const persistencePrefixes = persistenceKind === 's3'
        ? persistenceBuckets.map((_, index) => `CoCreateDB/benchmarks/request-response-${stamp}/org-${index + 1}/`)
        : []
    const children = Array.from({ length: instanceCount }, (_, instance) => {
        const outputPath = resolve(resultDirectory, `instance-${instance + 1}.json`)
        return new Promise((resolvePromise, reject) => {
            const child = spawn(process.execPath, [script, '--instance', String(instance), outputPath,
                `--total-records=${totalRecords}`, `--instances=${instanceCount}`,
                `--organization-id=${organizationIds[instance]}`,
                `--operations=${operations.join(',')}`, `--delete-count=${deleteCount}`,
                ...(persistenceKind !== 'disabled' ? [`--persistence-root=${persistenceRoots[instance]}`] : []),
                ...(persistenceKind === 's3' ? [`--persistence-bucket=${persistenceBuckets[instance]}`, `--persistence-prefix=${persistencePrefixes[instance]}`, `--persistence-region=${persistenceRegion}`] : []),
                `--persistence-kind=${persistenceKind}`,
                ...(operations.length === 1 ? ['--create-only'] : [])], {
                cwd: repo, stdio: 'inherit', env: process.env
            })
            child.once('error', reject)
            child.once('close', (code, signal) => resolvePromise({ outputPath, code, signal }))
        })
    })
    const outcomes = await Promise.all(children)
    const failed = outcomes.filter(outcome => outcome.code !== 0)
    if (failed.length) {
        const progress = await Promise.all(outcomes.map(async ({ outputPath, code, signal }) => {
            try { return { ...JSON.parse(await readFile(outputPath.replace(/\.json$/, '.progress.json'), 'utf8')), exitCode: code, signal } }
            catch { return { instance: outcomes.indexOf(outcomes.find(item => item.outputPath === outputPath)) + 1, status: 'no checkpoint', exitCode: code, signal } }
        }))
        const incomplete = { status: 'incomplete', benchmark: 'cocreatedb-local-crud-request-response', totalRecords,
            instanceCount, recordsPerInstance, persistenceKind,
            persistenceRoot: persistenceKind === 'disabled' ? null : persistenceRoot,
            persistenceRoots: persistenceKind === 'disabled' ? [] : persistenceRoots,
            persistenceBuckets: persistenceKind === 's3' ? persistenceBuckets : [],
            persistencePrefixes,
            progress, note: 'Completed request timings and queue counts were not available for every instance.' }
        await writeFile(resolve(resultDirectory, 'result.json'), JSON.stringify(incomplete, null, 2))
        await writeFile(resolve(resultDirectory, 'report.md'), `# CRUD request/response benchmark (incomplete)\n\n${JSON.stringify(incomplete, null, 2)}\n`)
        process.stdout.write(`BENCH_RESULT ${JSON.stringify({ ...incomplete, resultDirectory })}\n`)
        process.exitCode = 1
    } else {
    const outputs = outcomes.map(outcome => outcome.outputPath)
    const instances = await Promise.all(outputs.map(async path => JSON.parse(await readFile(path, 'utf8'))))
    const totalRequests = instances.reduce((sum, instance) => sum + instance.totalAcknowledgedRequests, 0)
    assert.equal(totalRequests, instances.reduce((sum, instance) => sum +
        operations.reduce((operationTotal, operation) => operationTotal + instance.operations[operation].count, 0), 0))
    const crudElapsedMs = Math.max(...instances.map(instance => instance.crudElapsedMs))
    const indexDrainMs = Math.max(...instances.map(instance => instance.indexDrainMs))
    const diskDrainMs = Math.max(...instances.map(instance => instance.diskDrainMs))
    const elapsedThroughDiskMs = Math.max(...instances.map(instance => instance.elapsedThroughDiskMs))
    const pooledOperations = Object.fromEntries(operations.map(operation => [operation,
        pooledSummary(instances.map(instance => instance.operations[operation]))]))
    const requestResponseDurationMs = Math.max(...instances.map(instance =>
        operations.reduce((sum, operation) => sum + instance.operations[operation].requestResponseDurationMs, 0)))
    const wallThroughputOpsPerSecond = totalRequests / (crudElapsedMs / 1000)
    const requestResponseThroughputOpsPerSecond = totalRequests / (requestResponseDurationMs / 1000)
    const summary = {
        status: instances.some(instance => instance.status !== 'passed') ? 'disk-errors' : 'passed',
        benchmark: 'cocreatedb-local-crud-request-response',
        identityMode: 'DB-generated UUID; _id is ordinary fixture application data',
        operationSet: operations,
        totalRecords,
        independentDbInstances: instanceCount,
        recordsPerInstance,
        requestsPerCrud: Object.fromEntries(operations.map(operation => [operation,
            instances.reduce((sum, instance) => sum + instance.operations[operation].count, 0)])),
        deleteRecordsPerInstance: operations.includes('delete') ? deleteCount : 0,
        totalAcknowledgedRequests: totalRequests,
        failedRequests: 0,
        persistence: persistenceKind === 'disabled' ? 'disabled' : persistenceKind === 's3' ? 'Local persistence with Bucket mirroring' : `${persistenceKind} local persistence`,
        persistenceRoot: persistenceKind === 'disabled' ? null : persistenceRoot,
        persistenceRoots: persistenceKind === 'disabled' ? [] : persistenceRoots,
        persistenceBuckets: persistenceKind === 's3' ? persistenceBuckets : [],
        persistencePrefixes,
        dbRoles: 'none; every process initializes a standalone DB instance',
        communication: 'no IPC in the request path; parent only starts processes and reads summaries after exit',
        timingBoundary: 'each local db.execute CRUD call; create fixture construction excluded',
        crudElapsedMs,
        indexDrainMs,
        diskDrainMs,
        elapsedThroughDiskMs,
        requestResponseDurationMs,
        aggregateThroughputOpsPerSecond: requestResponseThroughputOpsPerSecond,
        wallThroughputOpsPerSecond,
        operations: pooledOperations,
        instances: instances.map(({ operations: perOperation, ...instance }) => ({
            ...instance,
            operations: Object.fromEntries(Object.entries(perOperation).map(([name, value]) => {
                const { latencySampleMs, ...stats } = value
                return [name, stats]
            }))
        })),
        resultFiles: outputs.map(path => path.split('/').at(-1))
    }
    await writeFile(resolve(resultDirectory, 'result.json'), JSON.stringify(summary, null, 2))
    const report = [
        '# Local DB CRUD request/response benchmark', '',
        `Status: ${summary.status}. Dataset: ${totalRecords.toLocaleString()} records across ${instanceCount} independent DB instances (${recordsPerInstance.toLocaleString()} records per organization). Operations: ${operations.join(', ')}. Identity mode: ${summary.identityMode}.`,
        `Each process initialized its own standalone DB. There are no primary/worker roles and no IPC in the measured request path. Persistence: ${summary.persistence}${persistenceKind === 'disabled' ? '.' : persistenceKind === 's3' ? ` at ${persistenceBuckets.map((bucket, index) => `instance ${index + 1}: s3://${bucket}/${persistencePrefixes[index]}`).join('; ')}.` : ` at ${persistenceRoots.map((root, index) => `instance ${index + 1}: \`${root}\``).join('; ')}.`}`,
        'Each individual local `db.execute()` CRUD request was timed. Create fixture construction was outside its timing interval.', '',
        `- Total acknowledged CRUD requests: ${totalRequests.toLocaleString()}`,
        `- Sum of CRUD phase loop times (drain intervals excluded): ${crudElapsedMs.toFixed(2)} ms`,
        `- Sum of index drain intervals after create, update, and delete: ${indexDrainMs.toFixed(2)} ms`,
        `- Sum of persistence drain intervals after create, update, and delete indexing: ${diskDrainMs.toFixed(2)} ms`,
        `- Total elapsed through persistence adapter idle(): ${elapsedThroughDiskMs.toFixed(2)} ms`,
        `- Measured request/response interval on the slower instance: ${requestResponseDurationMs.toFixed(2)} ms`,
        `- Combined request/response throughput: ${summary.aggregateThroughputOpsPerSecond.toFixed(2)} acknowledged requests/s`,
        `- Wall run rate, including fixture and loop overhead: ${summary.wallThroughputOpsPerSecond.toFixed(2)} requests/s`, '',
        '## Lifecycle checkpoints', '',
        '| Instance | CRUD phase | CRUD phase time (ms) | Index backlog at request completion | Persistence backlog at request completion | Index drain (ms) | Persistence backlog at index completion | Persistence I/O in flight at index completion | Persistence drain (ms) | Persistence backlog after drain | Storage errors |',
        '|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
        ...summary.instances.flatMap(instance => instance.phaseSnapshots.map(snapshot => {
            const inflight = Object.values(snapshot.atIndexEnd.diskIO).reduce((sum, stats) => sum + stats.inFlight, 0)
            return `| ${instance.instance} | ${snapshot.operation} | ${snapshot.requestElapsedMs.toFixed(2)} | ${snapshot.before.indexBacklog} | ${snapshot.before.persistenceBacklog} | ${snapshot.indexDrainMs.toFixed(2)} | ${snapshot.atIndexEnd.persistenceBacklog} | ${inflight} | ${snapshot.diskDrainMs.toFixed(2)} | ${snapshot.after.persistenceBacklog} | ${snapshot.after.diskErrors} |`
        })),
        '',
        `## ${persistenceKind === 's3' ? 'Local persistence and Bucket' : 'Local persistence'} I/O at index completion`, '',
        ...summary.instances.flatMap(instance => [`### Instance ${instance.instance}`, '', '| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |', '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|', ...Object.entries(instance.diskIOAtIndexEnd).map(([key, stats]) => `| ${key} | ${stats.started} | ${stats.completed} | ${stats.inFlight} | ${stats.succeeded} | ${stats.notFound} | ${stats.failed} | ${stats.elapsedMs.toFixed(2)} | ${stats.maxMs.toFixed(2)} | ${stats.bytes} |`), '']),
        `## ${persistenceKind === 's3' ? 'Local persistence and Bucket' : 'Local persistence'} I/O after drain`, '',
        ...summary.instances.flatMap(instance => [`### Instance ${instance.instance}`, '', '| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |', '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|', ...Object.entries(instance.diskIOAtDiskEnd).map(([key, stats]) => `| ${key} | ${stats.started} | ${stats.completed} | ${stats.inFlight} | ${stats.succeeded} | ${stats.notFound} | ${stats.failed} | ${stats.elapsedMs.toFixed(2)} | ${stats.maxMs.toFixed(2)} | ${stats.bytes} |`), '']),
        '',
        'DB-to-persistence adapter operation returns at the end of CRUD (mutation returns are admission acknowledgements, not completed storage writes):', '',
        ...summary.instances.flatMap(instance => [`### Instance ${instance.instance}`, '', '| Persistence API operation | Calls | Returned | Failed | Return time (ms) | Max call (ms) |', '|---|---:|---:|---:|---:|---:|', ...Object.entries(instance.persistenceCallsAtCrudEnd).map(([key, stats]) => `| ${key} | ${stats.calls} | ${stats.returned} | ${stats.failed} | ${stats.elapsedMs.toFixed(2)} | ${stats.maxMs.toFixed(3)} |`), '']),
        '## Per-instance combined throughput', '',
        '| Instance | Organization | Requests | Elapsed (ms) | Throughput (ops/s) |',
        '|---:|---|---:|---:|---:|',
        ...summary.instances.map(instance => `| ${instance.instance} | ${instance.organizationId} | ${instance.totalAcknowledgedRequests} | ${instance.crudElapsedMs.toFixed(2)} | ${instance.crudThroughputOpsPerSecond.toFixed(2)} |`),
        '', '## Per-instance CPU and memory', '',
        '| Instance | CPU user + system (ms) | CPU / elapsed (%) | Start heap (MiB) | End heap (MiB) | Peak RSS (MiB) |',
        '|---:|---:|---:|---:|---:|---:|',
        ...summary.instances.map(instance => `| ${instance.instance} | ${(((instance.cpuUsageUs?.user ?? 0) + (instance.cpuUsageUs?.system ?? 0)) / 1000).toFixed(2)} | ${(instance.cpuUtilizationPercent ?? 0).toFixed(2)} | ${((instance.memoryAtStart?.heapUsed ?? 0) / 1048576).toFixed(2)} | ${((instance.memoryAtEnd?.heapUsed ?? 0) / 1048576).toFixed(2)} | ${((instance.peakRssBytes ?? 0) / 1048576).toFixed(2)} |`),
        '', '## Pooled operation results', '',
        '| CRUD | Acknowledged | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min (ms) | Max (ms) | Request/response throughput (ops/s) |',
        '|---|---:|---:|---:|---:|---:|---:|---:|---:|',
        ...operations.map(operation => {
            const value = summary.operations[operation]
            return `| ${operation} | ${value.count} | ${value.meanMs.toFixed(3)} | ${value.p50Ms.toFixed(3)} | ${value.p95Ms.toFixed(3)} | ${value.p99Ms.toFixed(3)} | ${value.minMs.toFixed(3)} | ${value.maxMs.toFixed(3)} | ${value.acknowledgedThroughputOpsPerSecond.toFixed(2)} |`
        }),
        '', `Latency quantiles use a bounded uniform reservoir of at most ${sampleLimit} samples per CRUD per instance; they are approximate. Counts, mean, min, and max are accumulated online. The collector retains no response objects and no full timing history.`,
        `This fixture drains index and persistence after create, update, and delete phases so each final leaf state reaches its assigned storage before the next mutation phase. Individual CRUD latency excludes fixture construction. ${persistenceKind === 's3' ? 'Bucket fetch timings measure remote request duration through local persistence until response headers arrive; response body consumption is excluded.' : 'Filesystem I/O comes from its optional onIO observer.'} Persistence adapter idle waits for adapter work, not a remote durability confirmation.`
    ].join('\n')
    await writeFile(resolve(resultDirectory, 'report.md'), report)
    process.stdout.write(`BENCH_RESULT ${JSON.stringify({ ...summary, resultDirectory })}\n`)
    }
}
