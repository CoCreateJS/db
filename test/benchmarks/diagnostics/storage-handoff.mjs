// Same lifecycle fixture and bulk/single CRUD pattern as worker-affinity.
// Storage execution is deliberately blocked: timings stop at index readiness,
// independently of backlog drain. Run each case in a fresh --expose-gc process.
import assert from 'node:assert/strict'
import { PerformanceObserver } from 'node:perf_hooks'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { createRuntime } from '../../../test-support/runtime.mjs'
import { MemoryDisk } from '../../../test-support/memory-disk.mjs'
import { createBenchmarkRecord, lifecycleRoot } from '../../fixtures/lifecycle.mjs'
import { waitForIndex } from '../shared/wait-for-index.mjs'
const sourceFingerprint = createHash('sha256')
for (const path of ['src/server/persistence/index.js', 'src/server/persistence/core.js', 'src/server/persistence/log.js', 'src/server/persistence/server.js', 'src/server/index.js', 'src/server/configuration.js', 'src/server/context.js', 'src/server/trees/index.js', 'src/server/trees/tree/index.js', 'src/server/trees/manager.js', 'src/server/trees/tree/leaves.js'])
    sourceFingerprint.update(readFileSync(new URL('../../../' + path, import.meta.url)))
const fingerprint = sourceFingerprint.digest('hex')
const records = Number(process.env.BENCH_RECORDS ?? 10000)
const samples = Number(process.env.BENCH_MUTATIONS ?? 1000)
const mode = process.env.BENCH_MODE ?? 'blocked-persistence'
const phases = [], gc = { count: 0, durationMs: 0, major: 0 }
const observer = new PerformanceObserver(list => { for (const entry of list.getEntries()) {
    gc.count++; gc.durationMs += entry.duration; if (entry.detail.kind === 4) gc.major++
} })
observer.observe({ entryTypes: ['gc'] })
let release
const hold = new Promise(resolve => { release = resolve })
const adapter = new MemoryDisk()
const access = adapter.access.bind(adapter)
adapter.access = async request => {
    if (request.operation === 'write' || request.operation === 'delete') await hold
    return await access(request)
}
const db = await createRuntime({}, { persistence: mode === 'blocked-persistence' ? adapter : false,
    config: { root: { length: 64 } } })
const scope = lifecycleRoot(records)
const send = async request => { const result = await db.execute({ ...scope, ...request }); assert.equal(result.success, true, result.error?.join('; ')); return result }
const queued = () => Object.values(adapter.queue).reduce((sum, group) => sum + group.size, 0)
let peakHeap = 0, peakRss = 0
const sample = () => { const m = process.memoryUsage(); peakHeap = Math.max(peakHeap, m.heapUsed); peakRss = Math.max(peakRss, m.rss); return m }
const timer = setInterval(sample, 25)
async function phase(name, count, fn) {
    const start = performance.now()
    await fn()
    const acknowledgementMs = performance.now() - start
    await waitForIndex(db, { timeoutMs: 180000 })
    const readyMs = performance.now() - start
    phases.push({ name, count, acknowledgementMs, readyMs, acknowledgementOpsPerSecond: count * 1000 / acknowledgementMs,
        indexedOpsPerSecond: count * 1000 / readyMs, storageBacklog: queued(), memory: sample() })
}
try {
    await phase('bulkCreate', records, async () => { for (let i = 0; i < records; i += 1000)
        await send({ execute: 'object.create', object: Array.from({ length: Math.min(1000, records-i) }, (_, j) => createBenchmarkRecord(i+j, records, scope.organizationId)) }) })
    const added = Array.from({ length: samples }, (_, i) => createBenchmarkRecord(records+i, records+samples, scope.organizationId))
    await phase('singleCreate', samples, async () => { for (const object of added) await send({ execute: 'object.create', object }) })
    await phase('singleRead', samples, async () => { for (const { uuid } of added) assert.equal((await send({ execute: 'object.read', object: { uuid } })).object.length, 1) })
    await phase('singleUpdate', samples, async () => { for (const { uuid } of added) await send({ execute: 'object.update', object: { uuid, '$inc.revision': 1 } }) })
    await phase('singleDelete', samples, async () => { for (const { uuid } of added) await send({ execute: 'object.delete', object: { uuid } }) })
    assert.equal((await send({ execute: 'object.read', object: { uuid: added[0].uuid } })).object.length, 0)
    await phase('bulkDelete', records, async () => { for (let i = 0; i < records; i += 1000)
        await send({ execute: 'object.delete', object: Array.from({ length: Math.min(1000, records-i) }, (_, j) => ({ uuid: createBenchmarkRecord(i+j, records, scope.organizationId).uuid })) }) })
    const beforeForcedGC = sample(), naturalGC = { ...gc }
    globalThis.gc?.()
    await new Promise(resolve => setImmediate(resolve))
    const afterForcedGC = sample()
    const result = { status: 'passed', mode, records, samples, dbRevision: process.env.BENCH_SOURCE_COMMIT ?? execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),
        node: process.version, sourceFingerprint: fingerprint, phases, peakHeap, peakRss, naturalGC, beforeForcedGC, afterForcedGC, storageBacklog: queued(),
        notes: 'Memory after forced GC is retained memory at an intentionally blocked adapter. Natural GC excludes that final forced collection. CRUD/index times exclude adapter drain.' }
    console.log(JSON.stringify(result))
    if (process.env.BENCH_OUTPUT) await writeFile(process.env.BENCH_OUTPUT, JSON.stringify(result, null, 2)+'\n')
} finally {
    clearInterval(timer); observer.disconnect(); release(); await db.persistence?.close(); await db.trees.close()
    while (Object.keys(adapter.queue).length) await new Promise(resolve => setImmediate(resolve))
}
