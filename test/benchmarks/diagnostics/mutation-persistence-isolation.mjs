import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const runner = join(repo, 'test/benchmarks/detailed-persistence-crud.mjs')
const operations = Number(process.env.COCREATE_DB_BENCH_OPERATIONS ?? 1000)
const trials = Number(process.env.COCREATE_DB_BENCH_TRIALS ?? 3)
const concurrency = 4
const modes = ['disabled', 'append-only', 'full']
const scenarios = ['update-uuid', 'delete-uuid']
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
const { access } = await import('node:fs/promises')
let persistenceSource = 'src/server/persistence.js'
try { await access(join(repo, persistenceSource)) }
catch { persistenceSource = 'src/server/persistence/index.js' }
const persistenceBlob = execFileSync('git', ['hash-object', persistenceSource], { cwd: repo, encoding: 'utf8' }).trim()
const swaps = (await readFile('/proc/swaps', 'utf8')).trim().split('\n')
if (swaps.length > 1) throw new Error('Swap is enabled; refusing to benchmark')
if (!Number.isSafeInteger(operations) || operations !== 1000) throw new Error('This focused run requires exactly 1000 operations')
if (!Number.isSafeInteger(trials) || trials < 1) throw new Error('Trials must be a positive integer')

const outputDirectory = resolve(process.env.COCREATE_DB_ISOLATION_OUTPUT ??
    join(repo, 'test/benchmarks/providers/cocreatedb/results/mutation-persistence-isolation'))
await mkdir(outputDirectory, { recursive: true })
const timestamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-')
const output = join(outputDirectory, `mutation-persistence-isolation-${timestamp}.json`)
const progress = output.replace(/\.json$/, '.progress.json')
const report = { status: 'running', revision, productionWorktree: { [persistenceSource]: persistenceBlob },
    operations, concurrency, trials, swap: swaps[0] ?? '', scenarios: {}, raw: {} }
const checkpoint = () => writeFile(progress, `${JSON.stringify(report, null, 2)}\n`)
const median = values => {
    const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2)
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

async function run(scenario, trial, mode) {
    const child = spawn(process.execPath, [runner, '--child', repo, scenario, String(trial), mode], {
        cwd: repo,
        env: { ...process.env, COCREATE_DB_BENCH_OPERATIONS: String(operations) },
        stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = '', stderr = ''
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    const [code] = await once(child, 'close')
    const rows = stdout.trim().split('\n').filter(line => line.startsWith('{')).map(JSON.parse)
    const result = rows.at(-1)
    if (code !== 0 || result?.status !== 'passed') throw new Error(`${scenario}/${mode}/${trial} failed: ${result?.error?.message ?? stderr}`)
    return result
}

const responseKeys = ['throughputOpsSec', 'avgLatencyMs', 'p50Ms', 'p95Ms', 'p99Ms']
function summarize(runs) {
    const response = Object.fromEntries(responseKeys.map(key => [key, median(runs.map(run => run.response[key]))]))
    const metric = key => median(runs.map(run => run[key] ?? 0))
    const fsMetrics = key => Object.fromEntries([...new Set(runs.flatMap(run => Object.keys(run[key] ?? {})))].sort()
        .map(name => [name, median(runs.map(run => run[key]?.[name] ?? 0))]))
    const indexAppendFilesystemOperations = fsMetrics('indexAppendFilesystemOperations')
    indexAppendFilesystemOperations['handle.invalidationWrite'] ??= 0
    return {
        response,
        indexDrainMs: metric('indexDrainMs'),
        oplogAppendElapsedMs: metric('oplogAppendElapsedMs'),
        oplogAppendCount: metric('oplogAppendCount'),
        oplogAppendRequestAvgMs: metric('oplogAppendRequestAvgMs'),
        materializationElapsedMs: metric('materializationElapsedMs'),
        persistenceDrainMs: metric('persistenceDrainMs'),
        totalCompletionMs: metric('totalCompletionMs'),
        peakRssBytes: metric('peakRssBytes'),
        materializationPaused: runs.every(run => run.persistenceMode !== 'append-only' || run.materializationPaused),
        correctness: runs.every(run => run.status === 'passed' && run.persistedSampleVerification.startsWith('passed')),
        operationFilesystemOperations: fsMetrics('operationFilesystemOperations'),
        indexAppendFilesystemOperations,
        drainFilesystemOperations: fsMetrics('drainFilesystemOperations'),
        filesystemOperationCounts: runs.map(run => run.filesystemOperationCounts.total),
        finalOplogBytes: metric('finalOplogBytes'),
        fixtureHash: runs[0].fixtureHash
    }
}

try {
    for (const scenario of scenarios) {
        report.raw[scenario] = Object.fromEntries(modes.map(mode => [mode, []]))
        for (let trial = 1; trial <= trials; trial++) {
            // Rotate configuration order to reduce warm-up and host-load bias.
            const offset = (trial - 1) % modes.length
            const order = [...modes.slice(offset), ...modes.slice(0, offset)]
            for (const mode of order) {
                process.stdout.write(`ISOLATION_START scenario=${scenario} mode=${mode} trial=${trial}/${trials}\n`)
                const result = await run(scenario, trial, mode)
                report.raw[scenario][mode].push(result)
                await checkpoint()
            }
        }
        const hashes = modes.map(mode => new Set(report.raw[scenario][mode].map(run => run.fixtureHash)))
        assert.ok(hashes.every(set => set.size === 1 && set.has(hashes[0].values().next().value)), `${scenario} fixture mismatch across persistence modes`)
        report.scenarios[scenario] = Object.fromEntries(modes.map(mode => [mode, summarize(report.raw[scenario][mode])]))
        await checkpoint()
    }
    report.status = 'passed'
    report.completedAt = new Date().toISOString()
    await writeFile(output, `${JSON.stringify(report, null, 2)}\n`)
    const n = value => Number(value).toFixed(2)
    const rows = scenarios.flatMap(scenario => modes.map(mode => {
        const value = report.scenarios[scenario][mode]
        return `| ${scenario} | ${mode} | ${n(value.response.throughputOpsSec)} | ${n(value.response.avgLatencyMs)} | ${n(value.response.p50Ms)} | ${n(value.response.p95Ms)} | ${n(value.response.p99Ms)} | ${n(value.indexDrainMs)} | ${n(value.oplogAppendElapsedMs)} | ${n(value.oplogAppendRequestAvgMs)} | ${n(value.materializationElapsedMs)} | ${n(value.persistenceDrainMs)} | ${n(value.totalCompletionMs)} | ${n(value.peakRssBytes / 2 ** 20)} | ${JSON.stringify(value.operationFilesystemOperations)} | ${JSON.stringify(value.indexAppendFilesystemOperations)} | ${JSON.stringify(value.drainFilesystemOperations)} |`
    })).join('\n')
    const markdown = `# Update and delete persistence isolation\n\nSource commit: \`${revision}\`; staged production persistence blob: \`${persistenceBlob}\`. The same worktree source was used for all modes. Fixture: lifecycle v3; requests per scenario: ${operations}; concurrency: ${concurrency}; trials: ${trials} (median); swap disabled. Dataset creation and persistence settling happen outside the timed request interval. Update and delete begin with the same resident dataset in every mode.\n\n- \`disabled\`: DB persistence adapter disabled; indexing remains active.\n- \`append-only\`: normal oplog adapter; destination writes/unlinks paused during the measured operation and index/appends, then released for close and correctness verification.\n- \`full\`: normal oplog append and background materialization.\n\nRequest latency ends at the DB response. Index drain, append settlement, materialization and close drain are measured separately. Filesystem columns show request response, post-response index/append, and close/drain windows. Post-response operations may include materialization in full mode. Each result verifies mutated/deleted data; enabled modes also reopen the DB for persisted-state checks. Fixture hashes match across all modes for each scenario.\n\n| Operation | Mode | Ops/s | Avg ms | p50 ms | p95 ms | p99 ms | Index drain ms | Oplog append span ms | Append request avg ms | Materialization ms | Close drain ms | Total completion ms | Peak RSS MiB | Response FS calls | Index/append FS calls | Close/drain FS calls |\n|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|---|\n${rows}\n\nTotal completion includes response workload, index drain and persistence close drain. Append-only materialization timing begins after the deliberate pause is released; full mode measures from the first destination write through the final destination write. Handle-level one-byte writes to oplog files are counted as invalidation writes. Raw trial measurements and file operation totals are in [JSON](${output.split('/').at(-1)}).\n`
    await writeFile(output.replace(/\.json$/, '.md'), markdown)
    await writeFile(progress, `${JSON.stringify({ status: 'passed', report: output }, null, 2)}\n`)
    process.stdout.write(`ISOLATION_REPORT ${output.replace(/\.json$/, '.md')}\n`)
    process.stdout.write(`ISOLATION_REPORT ${output}\n`)
} catch (error) {
    report.status = 'failed'
    report.error = { message: error.message, stack: error.stack }
    await checkpoint()
    throw error
}
