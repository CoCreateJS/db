import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'
import { createRuntime } from '../../../test-support/runtime.mjs'
import { createBenchmarkRecord } from '../../fixtures/lifecycle.mjs'
import { benchmarkOrganizationId } from '../../fixtures/organizations.mjs'
import { waitForIndex } from '../shared/wait-for-index.mjs'

const script = fileURLToPath(import.meta.url)
const repo = resolve(dirname(script), '../../..')
const gitRevision = path => {
    try { return execFileSync('git', ['-C', path, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() }
    catch { return 'unavailable' }
}
const dbRevision = process.env.COCREATE_DB_REVISION ?? gitRevision(repo)
const utilsRevision = process.env.COCREATE_UTILS_REVISION ?? gitRevision(resolve(repo, '../utils'))
const records = 10_000
const concurrency = 4
const treeSize = 64
const trials = 3
const percentile = (values, p) => {
    const sorted = [...values].sort((a, b) => a - b)
    return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)]
}

async function drain(runtime) {
    const indexStarted = performance.now()
    await waitForIndex(runtime, { timeoutMs: 600_000 })
    const indexDrainMs = performance.now() - indexStarted
    const persistenceStarted = performance.now()
    await runtime.persistence?.idle()
    const persistenceDrainMs = performance.now() - persistenceStarted
    // Persistence notifications can schedule more index work. Keep the phase
    // boundary settled before starting the next workload.
    await waitForIndex(runtime, { timeoutMs: 600_000 })
    await runtime.persistence?.idle()
    return { indexDrainMs, persistenceDrainMs: performance.now() - persistenceStarted }
}

async function phase(runtime, name, requests, select = () => undefined, validate = () => {}) {
    const latencies = new Array(requests.length)
    const outputs = new Array(requests.length)
    const started = performance.now()
    for (let offset = 0; offset < requests.length; offset += concurrency) {
        await Promise.all(requests.slice(offset, offset + concurrency).map(async (request, index) => {
            const began = performance.now()
            const response = await runtime.execute(request)
            latencies[offset + index] = performance.now() - began
            assert.equal(response?.success, true, `${name} request ${offset + index}: ${response?.error?.join('; ')}`)
            outputs[offset + index] = select(response, offset + index)
            return response
        }))
    }
    const durationMs = performance.now() - started
    const verificationStarted = performance.now()
    for (let index = 0; index < outputs.length; index++) validate(outputs[index], index)
    const verificationMs = performance.now() - verificationStarted
    const averageLatencyMs = latencies.reduce((sum, value) => sum + value, 0) / latencies.length
    return { outputs, metrics: {
        name, recordsProcessed: requests.length, durationMs,
        durationSeconds: durationMs / 1000,
        operationsPerSecond: requests.length / (durationMs / 1000),
        averageLatencyMs,
        p50LatencyMs: percentile(latencies, .50),
        p95LatencyMs: percentile(latencies, .95),
        p99LatencyMs: percentile(latencies, .99), verificationMs
    } }
}

async function verify(runtime, request, expected, label, validate = () => {}) {
    const response = await runtime.execute(request)
    assert.equal(response?.success, true, `${label}: ${response?.error?.join('; ')}`)
    assert.equal(response.object?.length, expected, `${label} count`)
    for (const object of response.object ?? []) validate(object)
    return response
}

async function runTrial(trial) {
    const persistenceDirectory = await mkdtemp(join(tmpdir(), `cocreate-crud-phases-${trial}-`))
    let runtime
    try {
        runtime = await createRuntime(undefined, {
            config: { persistencePath: persistenceDirectory }, size: treeSize
        })
        const organizationId = benchmarkOrganizationId(0)
        const root = { organizationId, storage: 'bench', database: 'app', array: 'records' }
        const fixtureStarted = performance.now()
        const documents = Array.from({ length: records }, (_, rank) =>
            createBenchmarkRecord(rank, records, organizationId, { includeIdentity: false }))
        const fixtureGenerationMs = performance.now() - fixtureStarted
        const createdUuids = new Array(records)
        const lifecycleStarted = performance.now()
        const phases = []
        const drains = {}
        const memory = {}

        const createRequests = documents.map(object => ({ ...root, execute: 'object.create', object }))
        const createPhase = await phase(runtime, 'create', createRequests,
            response => response.object?.[0],
            leaf => assert.ok(typeof leaf?.uuid === 'string' && leaf.uuid.length, 'create returned a DB UUID'))
        createdUuids.splice(0, records, ...createPhase.outputs.map(leaf => leaf.uuid))
        assert.equal(new Set(createdUuids).size, records, 'create returned unique DB UUIDs')
        phases.push(createPhase.metrics)
        drains.create = await drain(runtime)
        createPhase.metrics.totalDurationIncludingDrainMs = createPhase.metrics.durationMs +
            drains.create.indexDrainMs + drains.create.persistenceDrainMs
        assert.ok((await createPhase.outputs[0].getIndex('rank'))?.tree,
            'rank field is registered in the index before indexed-read timing')
        createPhase.outputs.length = 0
        memory.afterCreate = process.memoryUsage()

        await verify(runtime, { ...root, execute: 'object.read', filter: { query: {}, limit: records } }, records,
            'post-create dataset')
        const uuidReads = createdUuids.map(uuid => ({ ...root, execute: 'object.read', object: { uuid } }))
        const uuidPhase = await phase(runtime, 'uuidRead', uuidReads,
            response => response.object?.[0]?.uuid,
            (uuid, index) => assert.equal(uuid, createdUuids[index], `UUID read ${index} returns the requested record`))
        phases.push(uuidPhase.metrics)
        memory.afterUuidRead = process.memoryUsage()

        const indexedReads = documents.map(({ rank }) => ({ ...root, execute: 'object.read', filter: { query: { rank }, limit: 1 } }))
        const indexedPhase = await phase(runtime, 'indexedRead', indexedReads,
            response => ({ uuid: response.object?.[0]?.uuid, rank: response.object?.[0]?.rank }),
            (value, index) => {
                assert.equal(value?.uuid, createdUuids[index], `indexed read ${index} returns the matching record`)
                assert.equal(value?.rank, index)
            })
        phases.push(indexedPhase.metrics)
        memory.afterIndexedRead = process.memoryUsage()
        await verify(runtime, { ...root, execute: 'object.read', filter: { query: { rank: 4321 }, limit: 1 } }, 1,
            'indexed filter verification', object => assert.equal(object.rank, 4321))

        const updateRequests = createdUuids.map(uuid => ({ ...root, execute: 'object.update', object: { uuid, '$inc.revision': 1 } }))
        const updatePhase = await phase(runtime, 'update', updateRequests,
            response => ({ count: response.object?.length, revision: response.object?.[0]?.revision }),
            value => { assert.equal(value.count, 1); assert.equal(value.revision, 1) })
        phases.push(updatePhase.metrics)
        drains.update = await drain(runtime)
        updatePhase.metrics.totalDurationIncludingDrainMs = updatePhase.metrics.durationMs +
            drains.update.indexDrainMs + drains.update.persistenceDrainMs
        memory.afterUpdate = process.memoryUsage()
        await verify(runtime, { ...root, execute: 'object.read', filter: { query: { revision: 1 }, limit: records } }, records,
            'post-update dataset', object => assert.equal(object.revision, 1))

        const deleteRequests = createdUuids.map(uuid => ({ ...root, execute: 'object.delete', object: { uuid } }))
        const deletePhase = await phase(runtime, 'delete', deleteRequests,
            response => response.object?.length,
            count => assert.equal(count, 1, 'each delete removed one record'))
        phases.push(deletePhase.metrics)
        drains.delete = await drain(runtime)
        deletePhase.metrics.totalDurationIncludingDrainMs = deletePhase.metrics.durationMs +
            drains.delete.indexDrainMs + drains.delete.persistenceDrainMs
        memory.afterDelete = process.memoryUsage()
        await verify(runtime, { ...root, execute: 'object.read', filter: { query: {}, limit: records } }, 0,
            'post-delete dataset')
        assert.equal((await runtime.execute({ ...root, execute: 'object.read', object: { uuid: createdUuids[4321] } })).object.length, 0)

        const crudLifecycleMs = phases.reduce((sum, item) => sum + item.durationMs, 0) +
            Object.values(drains).reduce((sum, item) => sum + item.indexDrainMs + item.persistenceDrainMs, 0)
        const wallThroughVerificationMs = performance.now() - lifecycleStarted
        const result = {
            status: 'passed', trial, records, concurrency, treeSize,
        node: process.version, utilsRevision,
            persistence: 'local filesystem persistence; fresh temporary directory per trial',
            fixture: 'createBenchmarkRecord from test/fixtures/lifecycle.mjs; DB-generated UUIDs',
            fixtureGenerationMs, phases, drains, memory,
            crudLifecycleMs, crudLifecycleSeconds: crudLifecycleMs / 1000,
            wallThroughVerificationMs,
            peakRssBytes: process.resourceUsage().maxRSS * (process.platform === 'darwin' ? 1 : 1024),
            correctness: { createCount: records, uuidReadCount: records, indexedReadCount: records,
                indexedRankQuery: 'passed', rankIndexRegistration: 'passed', updatedRevisionCount: records, deletedCount: records,
                remainingCount: 0, persistedDrain: 'passed' }
        }
        return result
    } finally {
        if (runtime) {
            await runtime.trees.close()
            await runtime.persistence?.idle()
        }
        await rm(persistenceDirectory, { recursive: true, force: true })
    }
}

function median(values) {
    const sorted = [...values].sort((a, b) => a - b)
    return sorted[Math.floor(sorted.length / 2)]
}

function summary(trialResults) {
    const operations = ['create', 'uuidRead', 'indexedRead', 'update', 'delete']
    return {
        status: 'passed', benchmark: 'cocreatedb-independent-crud-phases',
        records, concurrency, treeSize, trials,
        node: process.version,
        utilsRevision,
        fixture: 'test/fixtures/lifecycle.mjs createBenchmarkRecord; DB-generated UUIDs',
        persistence: 'local filesystem persistence; fresh database per trial',
        operationMedians: Object.fromEntries(operations.map(name => {
            const values = trialResults.map(trial => trial.phases.find(item => item.name === name))
            const fields = ['recordsProcessed', 'durationSeconds', 'operationsPerSecond', 'averageLatencyMs',
                'p50LatencyMs', 'p95LatencyMs', 'p99LatencyMs']
            const metrics = Object.fromEntries(fields.map(field => [field, median(values.map(item => item[field]))]))
            metrics.totalDurationIncludingDrainSeconds = median(values.map((item, index) =>
                (item.totalDurationIncludingDrainMs ?? item.durationMs) / 1000))
            return [name, metrics]
        })),
        drainMedians: Object.fromEntries(['create', 'update', 'delete'].map(name => [name, {
            indexingSeconds: median(trialResults.map(trial => trial.drains[name].indexDrainMs / 1000)),
            persistenceSeconds: median(trialResults.map(trial => trial.drains[name].persistenceDrainMs / 1000))
        }])),
        phaseMemoryRssBytes: Object.fromEntries([
            ['create', 'afterCreate'], ['uuidRead', 'afterUuidRead'], ['indexedRead', 'afterIndexedRead'],
            ['update', 'afterUpdate'], ['delete', 'afterDelete']
        ].map(([name, key]) => [name, median(trialResults.map(trial => trial.memory[key].rss))])),
        crudLifecycleSeconds: median(trialResults.map(trial => trial.crudLifecycleSeconds)),
        peakRssBytes: median(trialResults.map(trial => trial.peakRssBytes)),
        trialResults: trialResults.map((trial, index) => `trial-${index + 1}.json`),
        correctness: trialResults.every(trial => trial.status === 'passed') ? 'passed' : 'failed'
    }
}

async function main() {
    const stamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-')
    const output = resolve(repo, `test/benchmarks/providers/cocreatedb/results/crud-phases-10k-${stamp}`)
    await mkdir(output, { recursive: true })
    const trialResults = []
    for (let trial = 1; trial <= trials; trial++) {
        const child = spawn(process.execPath, [script, '--trial', String(trial)], {
            cwd: repo, env: { ...process.env, COCREATE_CRUD_PHASES_OUTPUT: output },
            stdio: ['ignore', 'pipe', 'inherit']
        })
        let stdout = ''
        child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
        const code = await new Promise((resolvePromise, reject) => {
            child.once('error', reject)
            child.once('close', resolvePromise)
        })
        if (code !== 0) throw new Error(`CRUD benchmark trial ${trial} exited ${code}`)
        const line = stdout.trim().split('\n').at(-1)
        const result = JSON.parse(line)
        trialResults.push(result)
        await writeFile(join(output, `trial-${trial}.json`), `${JSON.stringify(result, null, 2)}\n`)
        process.stdout.write(`trial=${trial} create=${result.phases[0].operationsPerSecond.toFixed(1)}ops/s lifecycle=${result.crudLifecycleSeconds.toFixed(2)}s peakRSS=${(result.peakRssBytes / 1048576).toFixed(1)}MiB\n`)
    }
    const report = summary(trialResults)
    report.startedAt = stamp
    await writeFile(join(output, 'summary.json'), `${JSON.stringify(report, null, 2)}\n`)
    const operations = Object.entries(report.operationMedians).map(([name, value]) =>
        `| ${name} | ${value.recordsProcessed} | ${value.durationSeconds.toFixed(3)} | ${value.totalDurationIncludingDrainSeconds.toFixed(3)} | ${value.operationsPerSecond.toFixed(2)} | ${value.averageLatencyMs.toFixed(4)} | ${value.p50LatencyMs.toFixed(4)} | ${value.p95LatencyMs.toFixed(4)} | ${value.p99LatencyMs.toFixed(4)} | ${(report.phaseMemoryRssBytes[name] / 1048576).toFixed(2)} |`).join('\n')
    const drains = Object.entries(report.drainMedians).map(([name, value]) =>
        `| ${name} | ${(value.indexingSeconds * 1000).toFixed(2)} | ${(value.persistenceSeconds * 1000).toFixed(2)} |`).join('\n')
    const markdown = `# CoCreateDB 10K independent CRUD phases\n\n` +
        `Commit: ${dbRevision}; Node: ${report.node}; Utils: ${report.utilsRevision}; Tree size: ${treeSize}; concurrency: ${concurrency}; trials: ${trials}.\n\n` +
        `Fixture: ${report.fixture}. Each trial used a fresh DB and local persistence directory. Request latency is measured around each DB request. Index and persistence drains are reported separately and are excluded from request latency.\n\n` +
        `## Operation medians\n\n| Operation | Records | Execution (s) | Total incl. drain (s) | Ops/s | Avg (ms) | P50 (ms) | P95 (ms) | P99 (ms) | RSS after phase (MiB) |\n|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|\n${operations}\n\n` +
        `## Mutation phase drains\n\n| After phase | Index drain (ms) | Persistence drain (ms) |\n|---|---:|---:|\n${drains}\n\n` +
        `CRUD lifecycle median: ${report.crudLifecycleSeconds.toFixed(3)} seconds, including mutation phase drains. Peak RSS median: ${(report.peakRssBytes / 1048576).toFixed(2)} MiB. Correctness checks passed for counts, UUID reads, indexed queries, updated revisions, deletion, and empty final state.\n\n` +
        `Individual trials are in \`trial-1.json\` through \`trial-3.json\`; aggregate data is in \`summary.json\`.\n`
    await writeFile(join(output, 'report.md'), markdown)
    process.stdout.write(`results=${output}\n`)
}

if (process.argv[2] === '--trial') {
    const trial = Number(process.argv[3])
    const result = await runTrial(trial)
    process.stdout.write(JSON.stringify(result) + '\n')
} else {
    await main()
}
