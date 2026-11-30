import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import Disk from '@cocreate/disk'
import { createRuntime } from '../../../src/runtime.js'
import { createBenchmarkRecord } from '../../fixtures/lifecycle.mjs'

const script = fileURLToPath(import.meta.url)
const repo = resolve(dirname(script), '../../..')
const resultRoot = resolve(repo, 'test/benchmarks/providers/cocreatedb/results')
const operations = process.argv.includes('--create-only') ? ['create'] : ['create', 'read', 'update', 'delete']
const omitIdentity = process.argv.includes('--omit-id')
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
        const stats = calls[key] ??= { calls: 0, completed: 0, failed: 0, elapsedMs: 0, maxMs: 0 }
        const elapsedMs = performance.now() - started
        stats.calls++
        stats.completed++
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

async function runInstance(instance, outputPath, totalRecords, instanceCount, persistenceRoot, persistenceKind) {
    const recordsPerInstance = totalRecords / instanceCount
    const organizationId = (instance + 1).toString(16).padStart(24, '0')
    const root = { organization_id: organizationId, storage: 'bench', database: 'app', array: 'records' }
    const collectors = Object.fromEntries(operations.map(operation => [operation, createCollector()]))
    // Keep only IDs, not response objects, so generated-ID creates can be used
    // by the later read/update/delete phases without retaining the dataset.
    const createdUuids = new Array(recordsPerInstance)
    const adapter = persistenceKind === 'disabled' ? undefined : await Disk.init({ directory: persistenceRoot })
    const trackedPersistence = adapter ? createTrackedPersistence(adapter) : undefined
    const db = await createRuntime(undefined, { prompt: false,
        persistence: trackedPersistence?.resource ?? false, mode: 'adaptive', size: 64 })
    const started = performance.now()
    let currentOperation = 'create'
    let currentCompleted = 0
    const progressPath = outputPath.replace(/\.json$/, '.progress.json')
    const writeProgress = async () => {
        const operationsCompleted = Object.fromEntries(operations.map(operation => [operation, collectors[operation].summary()]))
        await writeFile(progressPath, JSON.stringify({
            status: 'running', instance: instance + 1, organizationId, records: recordsPerInstance,
            currentOperation, currentCompleted, elapsedMs: performance.now() - started,
            operations: operationsCompleted,
            indexBacklog: db.pendingIndexCount,
            persistenceBacklog: db.pendingPersistenceCount,
            persistenceCalls: trackedPersistence?.calls ?? {}
        }))
    }
    try {
        const sendMeasured = async (operation, request) => {
            const before = performance.now()
            const response = await db.send(request)
            const elapsed = performance.now() - before
            if (response?.success !== true)
                throw new Error(`${operation} failed: ${JSON.stringify(response?.error ?? response)}`)
            collectors[operation].add(elapsed)
            return response
        }

        for (let rank = 0; rank < recordsPerInstance; rank++) {
            // Build each input only when needed; fixture creation is outside the timed call.
            const object = createBenchmarkRecord(rank, recordsPerInstance, organizationId)
            if (omitIdentity) { delete object.uuid; delete object._id }
            const response = await sendMeasured('create', { ...root, method: 'object.create', object })
            assert.equal(response.object?.length, 1, `create ${rank} did not return one object`)
            assert.equal(typeof response.object[0]?.uuid, 'string', `create ${rank} did not return a generated UUID`)
            createdUuids[rank] = response.object[0].uuid
            currentCompleted = rank + 1
            if ((rank + 1) % 5_000 === 0) {
                await writeProgress()
                process.stdout.write(`BENCH_PROGRESS instance=${instance + 1} create=${rank + 1}/${recordsPerInstance}\n`)
            }
        }

        for (const operation of operations.filter(operation => operation !== 'create')) {
            currentOperation = operation
            currentCompleted = 0
            for (let rank = 0; rank < recordsPerInstance; rank++) {
                const uuid = createdUuids[rank]
                const request = operation === 'read'
                    ? { ...root, method: 'object.read', object: { uuid } }
                    : operation === 'update'
                        ? { ...root, method: 'object.update', object: { uuid, '$inc.revision': 1 } }
                        : { ...root, method: 'object.delete', object: { uuid } }
                const response = await sendMeasured(operation, request)
                assert.equal(response.object?.length, 1, `${operation} ${rank} did not affect one object`)
                currentCompleted = rank + 1
                if ((rank + 1) % 5_000 === 0) {
                    await writeProgress()
                    process.stdout.write(`BENCH_PROGRESS instance=${instance + 1} ${operation}=${rank + 1}/${recordsPerInstance}\n`)
                }
            }
        }

        const elapsedMs = performance.now() - started
        const perOperation = Object.fromEntries(operations.map(operation => [operation, collectors[operation].summary()]))
        const totalAcknowledgedRequests = operations.reduce((sum, operation) => sum + perOperation[operation].count, 0)
        const persistenceBacklogAtCrudEnd = db.pendingPersistenceCount
        const indexBacklogAtCrudEnd = db.pendingIndexCount
        const result = {
            instance: instance + 1,
            organizationId,
            records: recordsPerInstance,
            totalAcknowledgedRequests,
            failedRequests: 0,
            elapsedMs,
            totalThroughputOpsPerSecond: totalAcknowledgedRequests / (elapsedMs / 1000),
            indexBacklogAtCrudEnd,
            persistenceBacklogAtCrudEnd,
            persistenceCallsAtCrudEnd: trackedPersistence?.calls ?? {},
            operations: perOperation,
            persistence: persistenceKind === 'disabled' ? 'disabled' : `${persistenceKind} via local Disk adapter`,
            persistenceRoot: persistenceKind === 'disabled' ? null : persistenceRoot,
            timingBoundary: 'each local db.send CRUD call; no IPC'
        }
        await writeFile(outputPath, JSON.stringify(result, null, 2))
        await unlink(progressPath).catch(() => {})
    } finally {
        await db.close()
    }
}

if (process.argv[2] === '--instance') {
    await runInstance(Number(process.argv[3]), process.argv[4], argument('total-records', 100_000),
        argument('instances', 2), stringArgument('persistence-root', ''), stringArgument('persistence-kind', 'local disk'))
} else {
    const totalRecords = argument('total-records', 100_000)
    const instanceCount = argument('instances', 2)
    if (!Number.isSafeInteger(totalRecords) || totalRecords < 1 || !Number.isSafeInteger(instanceCount) || instanceCount < 1 || totalRecords % instanceCount)
        throw new Error('--total-records must be divisible by a positive --instances value')
    const recordsPerInstance = totalRecords / instanceCount
    const stamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-')
    const persistenceKind = stringArgument('persistence-kind', 'local-disk')
    const defaultPersistenceBase = persistenceKind === 'NFS'
        ? '/mnt/efs/db/CoCreateDB/benchmarks'
        : '/home/ubuntu/.cocreate/db/benchmarks/CoCreateDB'
    const persistenceRoot = persistenceKind === 'disabled' ? null :
        resolve(stringArgument('persistence-root', defaultPersistenceBase), `request-response-crud-${totalRecords}-${instanceCount}x-${stamp}`)
    const runLabel = `${persistenceKind}${omitIdentity ? '-generated-id' : ''}${operations.length === 1 ? '-create-only' : ''}`
    const resultDirectory = resolve(resultRoot, `request-response-crud-${runLabel}-${totalRecords}-${instanceCount}x-${stamp}`)
    await mkdir(resultDirectory, { recursive: true })
    if (persistenceKind !== 'disabled') await mkdir(persistenceRoot, { recursive: true })
    const children = Array.from({ length: instanceCount }, (_, instance) => {
        const outputPath = resolve(resultDirectory, `instance-${instance + 1}.json`)
        return new Promise((resolvePromise, reject) => {
            const child = spawn(process.execPath, [script, '--instance', String(instance), outputPath,
                `--total-records=${totalRecords}`, `--instances=${instanceCount}`,
                ...(persistenceRoot ? [`--persistence-root=${persistenceRoot}`] : []),
                `--persistence-kind=${persistenceKind}`,
                ...(omitIdentity ? ['--omit-id'] : []), ...(operations.length === 1 ? ['--create-only'] : [])], {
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
            instanceCount, recordsPerInstance, persistenceKind, persistenceRoot: persistenceKind === 'disabled' ? null : persistenceRoot,
            progress, note: 'Completed request timings and queue counts were not available for every instance.' }
        await writeFile(resolve(resultDirectory, 'result.json'), JSON.stringify(incomplete, null, 2))
        await writeFile(resolve(resultDirectory, 'report.md'), `# CRUD request/response benchmark (incomplete)\n\n${JSON.stringify(incomplete, null, 2)}\n`)
        process.stdout.write(`BENCH_RESULT ${JSON.stringify({ ...incomplete, resultDirectory })}\n`)
        process.exitCode = 1
    } else {
    const outputs = outcomes.map(outcome => outcome.outputPath)
    const instances = await Promise.all(outputs.map(async path => JSON.parse(await readFile(path, 'utf8'))))
    const totalRequests = instances.reduce((sum, instance) => sum + instance.totalAcknowledgedRequests, 0)
    assert.equal(totalRequests, totalRecords * operations.length)
    const elapsedMs = Math.max(...instances.map(instance => instance.elapsedMs))
    const pooledOperations = Object.fromEntries(operations.map(operation => [operation,
        pooledSummary(instances.map(instance => instance.operations[operation]))]))
    const requestResponseDurationMs = Math.max(...instances.map(instance =>
        operations.reduce((sum, operation) => sum + instance.operations[operation].requestResponseDurationMs, 0)))
    const wallThroughputOpsPerSecond = totalRequests / (elapsedMs / 1000)
    const requestResponseThroughputOpsPerSecond = totalRequests / (requestResponseDurationMs / 1000)
    const summary = {
        status: 'passed',
        benchmark: 'cocreatedb-local-crud-request-response',
        identityMode: omitIdentity ? 'DB-generated UUID and _id; fixture supplied neither' : 'fixture-supplied identity',
        operationSet: operations,
        totalRecords,
        independentDbInstances: instanceCount,
        recordsPerInstance,
        requestsPerCrud: totalRecords,
        totalAcknowledgedRequests: totalRequests,
        failedRequests: 0,
        persistence: persistenceKind === 'disabled' ? 'disabled' : `${persistenceKind} via local Disk adapter`,
        persistenceRoot: persistenceKind === 'disabled' ? null : persistenceRoot,
        dbRoles: 'none; every process initializes a standalone DB instance',
        communication: 'no IPC in the request path; parent only starts processes and reads summaries after exit',
        timingBoundary: 'each local db.send CRUD call; create fixture construction excluded',
        elapsedMs,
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
        `Each process initialized its own standalone DB. There are no primary/worker roles and no IPC in the measured request path. Persistence: ${summary.persistence}${persistenceKind === 'disabled' ? '.' : ` at \`${persistenceRoot}\`.`}`,
        'Each individual local `db.send()` CRUD request was timed. Create fixture construction was outside its timing interval.', '',
        `- Total acknowledged CRUD requests: ${totalRequests.toLocaleString()}`,
        `- Concurrent wall elapsed time: ${elapsedMs.toFixed(2)} ms`,
        `- Measured request/response interval on the slower instance: ${requestResponseDurationMs.toFixed(2)} ms`,
        `- Combined request/response throughput: ${summary.aggregateThroughputOpsPerSecond.toFixed(2)} acknowledged requests/s`,
        `- Wall run rate, including fixture and loop overhead: ${summary.wallThroughputOpsPerSecond.toFixed(2)} requests/s`, '',
        '## Queue snapshot after CRUD', '',
        '| Instance | Pending index items | Pending persistence items |',
        '|---:|---:|---:|',
        ...summary.instances.map(instance => `| ${instance.instance} | ${instance.indexBacklogAtCrudEnd} | ${instance.persistenceBacklogAtCrudEnd} |`),
        '',
        'Adapter operation counts and awaited durations at the end of CRUD:', '',
        ...summary.instances.flatMap(instance => [`### Instance ${instance.instance}`, '', '| Disk operation | Calls | Total awaited/admission time (ms) | Max call (ms) | Failures |', '|---|---:|---:|---:|---:|', ...Object.entries(instance.persistenceCallsAtCrudEnd).map(([key, stats]) => `| ${key} | ${stats.calls} | ${stats.elapsedMs.toFixed(2)} | ${stats.maxMs.toFixed(3)} | ${stats.failed} |`), '']),
        '## Per-instance combined throughput', '',
        '| Instance | Organization | Requests | Elapsed (ms) | Throughput (ops/s) |',
        '|---:|---|---:|---:|---:|',
        ...summary.instances.map(instance => `| ${instance.instance} | ${instance.organizationId} | ${instance.totalAcknowledgedRequests} | ${instance.elapsedMs.toFixed(2)} | ${instance.totalThroughputOpsPerSecond.toFixed(2)} |`),
        '', '## Pooled operation results', '',
        '| CRUD | Acknowledged | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min (ms) | Max (ms) | Request/response throughput (ops/s) |',
        '|---|---:|---:|---:|---:|---:|---:|---:|---:|',
        ...operations.map(operation => {
            const value = summary.operations[operation]
            return `| ${operation} | ${value.count} | ${value.meanMs.toFixed(3)} | ${value.p50Ms.toFixed(3)} | ${value.p95Ms.toFixed(3)} | ${value.p99Ms.toFixed(3)} | ${value.minMs.toFixed(3)} | ${value.maxMs.toFixed(3)} | ${value.acknowledgedThroughputOpsPerSecond.toFixed(2)} |`
        }),
        '', `Latency quantiles use a bounded uniform reservoir of at most ${sampleLimit} samples per CRUD per instance; they are approximate. Counts, mean, min, and max are accumulated online. The collector retains no response objects and no full timing history.`,
        'Wall throughput is total acknowledged CRUD requests divided by concurrent wall elapsed time. Request/response throughput uses the slower instance’s accumulated request duration. Queue values are sampled immediately after the final CRUD response; the benchmark does not explicitly wait for persistence to drain.'
    ].join('\n')
    await writeFile(resolve(resultDirectory, 'report.md'), report)
    process.stdout.write(`BENCH_RESULT ${JSON.stringify({ ...summary, resultDirectory })}\n`)
    }
}
