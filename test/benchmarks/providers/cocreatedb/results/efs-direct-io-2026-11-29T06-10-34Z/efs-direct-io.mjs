import { spawn } from 'node:child_process'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'

const script = fileURLToPath(import.meta.url)
const cases = [
    { label: 'pool4-concurrency4', pool: 4, concurrency: 4 },
    { label: 'pool4-concurrency16-current', pool: 4, concurrency: 16 },
    { label: 'pool16-concurrency16', pool: 16, concurrency: 16 },
    { label: 'pool16-concurrency64', pool: 16, concurrency: 64 }
]
const durationMs = 60_000
const payload = Buffer.alloc(1024, 0x61)

if (process.argv[2] === 'worker') {
    const [, , , root, workerId, concurrencyText, durationText] = process.argv
    const concurrency = Number(concurrencyText)
    const endAt = performance.now() + Number(durationText)
    let sequence = 0, completed = 0
    const latencies = []
    async function lane(laneId) {
        const base = join(root, `organization-${workerId}`, laneId % 2 ? 'leaves' : 'branches')
        while (performance.now() < endAt) {
            const id = `${process.pid}-${laneId}-${sequence++}`
            const target = join(base, `${id}.json`)
            const temporary = `${target}.${id}.tmp`
            const started = performance.now()
            await writeFile(temporary, payload)
            await rename(temporary, target)
            completed++
            latencies.push(performance.now() - started)
        }
    }
    await Promise.all(Array.from({ length: concurrency }, (_, laneId) => lane(laneId)))
    const elapsedMs = Number(durationText)
    latencies.sort((a, b) => a - b)
    const percentile = p => latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))] ?? 0
    process.stdout.write(JSON.stringify({ workerId: Number(workerId), concurrency, completed,
        bytes: completed * payload.length, elapsedMs, p50WriteRenameMs: percentile(0.5),
        p95WriteRenameMs: percentile(0.95), maxWriteRenameMs: latencies.at(-1) ?? 0 }))
    process.exit(0)
}

const efsRoot = '/mnt/efs/db'
const runRoot = join(efsRoot, '.efs-direct-io-2026-11-29T06-10-34Z')
const results = []
for (const testCase of cases) {
    const caseRoot = join(runRoot, testCase.label)
    for (const workerId of [1, 2]) {
        for (const kind of ['leaves', 'branches'])
            await mkdir(join(caseRoot, `organization-${workerId}`, kind), { recursive: true })
    }
    const startedAt = new Date().toISOString()
    const workers = await Promise.all([1, 2].map(workerId => new Promise((resolvePromise, reject) => {
        const child = spawn(process.execPath, [script, 'worker', caseRoot, String(workerId),
            String(testCase.concurrency), String(durationMs)], {
            env: { ...process.env, UV_THREADPOOL_SIZE: String(testCase.pool) },
            stdio: ['ignore', 'pipe', 'pipe']
        })
        let stdout = '', stderr = ''
        child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
        child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
        child.once('error', reject)
        child.once('close', code => code === 0 ? resolvePromise(JSON.parse(stdout)) :
            reject(new Error(`${testCase.label} worker ${workerId} exited ${code}: ${stderr}`)))
    })))
    results.push({ ...testCase, startedAt, endedAt: new Date().toISOString(), durationMs,
        payloadBytes: payload.length, workers,
        totalCompletedFiles: workers.reduce((sum, worker) => sum + worker.completed, 0),
        totalBytes: workers.reduce((sum, worker) => sum + worker.bytes, 0),
        logicalFileWritesPerSecond: workers.reduce((sum, worker) => sum + worker.completed, 0) / (durationMs / 1000),
        filesystemApiCallsPerSecond: workers.reduce((sum, worker) => sum + worker.completed, 0) * 2 / (durationMs / 1000),
        payloadMiBPerSecond: workers.reduce((sum, worker) => sum + worker.bytes, 0) / (durationMs / 1000) / 1048576 })
    process.stdout.write(`${JSON.stringify({ case: testCase.label, files: results.at(-1).totalCompletedFiles,
        fileWritesPerSec: Number(results.at(-1).logicalFileWritesPerSecond.toFixed(1)),
        apiCallsPerSec: Number(results.at(-1).filesystemApiCallsPerSecond.toFixed(1)),
        MiBps: Number(results.at(-1).payloadMiBPerSecond.toFixed(3)) })}\n`)
    await rm(caseRoot, { recursive: true, force: true })
}

const report = {
    test: 'Direct EFS writeFile plus rename I/O; two independent organization-style directory trees',
    efsMount: '/mnt/efs/db',
    efsRoot,
    payloadBytes: payload.length,
    durationMs,
    filesystemApiCallDefinition: 'Two counted API calls per successful file: writeFile(temp) and rename(temp,target). This is not AWS CloudWatch IOPS.',
    limitations: ['No fsync was added; this matches the current DB disk adapter behavior.',
        'Node filesystem API operations are not identical to NFS RPCs or EFS CloudWatch IOPS.',
        'Each case ran two child processes to represent two worker instances; UV_THREADPOOL_SIZE was set before each child started.'],
    cases: results
}
await writeFile(new URL('./result.json', import.meta.url), JSON.stringify(report, null, 2))
const table = results.map(item => `| ${item.label} | ${item.pool} | ${item.concurrency} | ${item.totalCompletedFiles} | ${item.logicalFileWritesPerSecond.toFixed(1)} | ${item.filesystemApiCallsPerSecond.toFixed(1)} | ${item.payloadMiBPerSecond.toFixed(3)} |`).join('\n')
const reportText = `# Direct EFS write benchmark\n\n` +
    `Mount: \`${efsRoot}\` (NFSv4.1). Each test used two child processes and organization-style leaf/branch directories. Each successful operation wrote one 1 KiB temporary file and renamed it to its final name. Each case ran for 60 seconds.\n\n` +
    `| Case | libuv pool per process | concurrent write lanes per process | Files written | File writes/s | write+rename API calls/s | MiB/s |\n| --- | ---: | ---: | ---: | ---: | ---: | ---: |\n${table}\n\n` +
    `File writes/s counts successful file transactions. API calls/s counts writeFile plus rename. Neither is an exact NFS RPC or EFS CloudWatch IOPS count. No fsync was added, matching the DB adapter. Temporary EFS files were removed after each case. Raw worker timings and errors are in [result.json](./result.json); the reproducible harness is [efs-direct-io.mjs](./efs-direct-io.mjs).\n`
await writeFile(new URL('./report.md', import.meta.url), reportText)
await rm(runRoot, { recursive: true, force: true })
process.stdout.write(`Saved report to ${resolve(new URL('./report.md', import.meta.url).pathname)}\n`)
