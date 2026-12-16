import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { mkdtemp, rm, readdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'

const repo = resolve(process.env.COCREATE_DB_BENCH_ROOT ?? join(dirname(fileURLToPath(import.meta.url)), '../..'))
const ioCounts = Object.create(null)
const roots = new Set()
for (const method of ['open', 'mkdir', 'writeFile', 'rename', 'unlink', 'truncate', 'stat', 'readdir']) {
    const original = fs[method]
    fs[method] = async (...args) => {
        const paths = args.slice(0, method === 'rename' ? 2 : 1).map(String)
        if (paths.some(path => [...roots].some(root => path.startsWith(root))))
            ioCounts[method] = (ioCounts[method] ?? 0) + 1
        return original(...args)
    }
}
syncBuiltinESMExports()
const DB = (await import(pathToFileURL(join(repo, 'src/server/index.js')))).default
const percentile = (values, p) => values[Math.min(values.length - 1, Math.ceil(values.length * p) - 1)]

async function filesystemSummary(root) {
    let files = 0, bytes = 0, logFiles = 0, logBytes = 0, emptyLogFiles = 0
    async function walk(directory) {
        for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
            const path = join(directory, entry.name)
            if (entry.isDirectory()) await walk(path)
            else {
                const size = (await stat(path)).size
                files++; bytes += size
                if (entry.name.endsWith('.log')) { logFiles++; logBytes += size; if (!size) emptyLogFiles++ }
            }
        }
    }
    await walk(root)
    return { files, bytes, logFiles, logBytes, emptyLogFiles }
}

async function run(total) {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-crud-bench-'))
    roots.add(directory)
    const startingIo = { ...ioCounts }
    const db = await DB.init({}, { prompt: false, config: { persistence: { path: directory }, root: { length: 64 } } })
    const latencies = []
    let completed = 0
    const started = performance.now(), concurrency = 4
    const createCount = Math.floor(total * .2), updateCount = Math.floor(total * .4)
    const readCount = Math.floor(total * .2), deleteCount = total - createCount - updateCount - readCount
    async function phase(count, invoke) {
        for (let offset = 0; offset < count; offset += concurrency) {
            const batch = []
            for (let i = offset; i < Math.min(count, offset + concurrency); i++) batch.push((async () => {
                const began = performance.now()
                const response = await invoke(i)
                if (!response?.success) throw new Error(response?.error?.join('; ') ?? 'CRUD request failed')
                latencies.push(performance.now() - began)
                completed++
            })())
            await Promise.all(batch)
        }
    }
    const scope = { organizationId: 'bench-org', storage: 'bench', database: 'app', array: 'records' }
    try {
        await phase(createCount, i => db.execute({ ...scope, execute: 'object.create', object: { uuid: `bench-${i}`, value: 0 } }))
        await phase(Math.floor(updateCount / 2), i => db.execute({ ...scope, execute: 'object.update', object: { uuid: `bench-${i % createCount}`, '$inc.value': 1 } }))
        await phase(Math.ceil(updateCount / 2), i => db.execute({ ...scope, execute: 'object.update', object: { uuid: `bench-${i % createCount}`, '$inc.value': 1 } }))
        const checkpoint = await db.execute({ ...scope, execute: 'object.read', object: { uuid: 'bench-0' } })
        if (!checkpoint.success || checkpoint.object[0]?.value !== 2) throw new Error('Repeated update checkpoint mismatch')
        await phase(readCount, i => db.execute({ ...scope, execute: 'object.read', object: { uuid: `bench-${i % createCount}` } }))
        await phase(deleteCount, i => db.execute({ ...scope, execute: 'object.delete', object: { uuid: `bench-${i % createCount}` } }))
        const deleted = await db.execute({ ...scope, execute: 'object.read', object: { uuid: 'bench-0' } })
        if (!deleted.success || deleted.object.length) throw new Error('Delete verification failed')
        const elapsedMs = performance.now() - started
        const drainStarted = performance.now()
        await db.trees.close()
        await db.persistence?.idle()
        const persistenceDrainMs = performance.now() - drainStarted
        const totalCompletionMs = performance.now() - started
        const files = await filesystemSummary(directory)
        latencies.sort((a, b) => a - b)
        const peakRssBytes = process.resourceUsage().maxRSS * (process.platform === 'darwin' ? 1 : 1024)
        const filesystemOperations = Object.fromEntries(Object.entries(ioCounts).map(([key, value]) => [key, value - (startingIo[key] ?? 0)]))
        console.log(JSON.stringify({ total, completed, concurrency, elapsedMs: +elapsedMs.toFixed(2),
            persistenceDrainMs: +persistenceDrainMs.toFixed(2), totalCompletionMs: +totalCompletionMs.toFixed(2),
            throughputOpsSec: +(completed / (elapsedMs / 1000)).toFixed(2),
            avgLatencyMs: +(latencies.reduce((sum, value) => sum + value, 0) / latencies.length).toFixed(4),
            p50Ms: +percentile(latencies, .5).toFixed(4), p95Ms: +percentile(latencies, .95).toFixed(4),
            p99Ms: +percentile(latencies, .99).toFixed(4), peakRssBytes, ...files, filesystemOperations }))
    } finally {
        await db.trees.close().catch(() => {})
        await db.persistence?.idle().catch(() => {})
        roots.delete(directory)
        await rm(directory, { recursive: true, force: true })
    }
}

const sizes = process.env.COCREATE_DB_BENCH_SIZES?.split(',').map(Number) ?? [1000, 10000, 100000]
for (const size of sizes) {
    if (!Number.isSafeInteger(size) || size < 1) throw new TypeError(`Invalid benchmark size: ${size}`)
    await run(size)
}
