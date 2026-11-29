// Historical comparison renderer. Input names/schema match the archived reports.
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
const directory = resolve(process.argv[2] ?? 'test/benchmarks/providers/cocreatedb/results/fire-and-forget')
const read = async path => JSON.parse(await readFile(`${directory}/${path}`, 'utf8'))
const median = values => { const sorted = [...values].sort((a,b) => a-b); const i = Math.floor(sorted.length/2); return sorted.length%2 ? sorted[i] : (sorted[i-1]+sorted[i])/2 }
const mib = value => value/1048576
const percent = (before, after) => `${((after/before-1)*100).toFixed(1)}%`
const n = value => value.toLocaleString('en-US', { maximumFractionDigits: 1 })
const blocked = []
for (const mode of ['blocked-disk', 'blocked-persistence', 'memory']) {
    const variants = {}
    for (const variant of ['before', 'after']) {
        const runs = await Promise.all([1,2,3].map(i => read(i === 1 && variant === 'before' ? `${variant}-${mode}.json` : `${variant}-${mode}-repeat${i}.json`)))
        variants[variant] = { runs, retainedHeapMiB: median(runs.map(d => mib(d.afterForcedGC.heapUsed))),
            naturalGcMs: median(runs.map(d => d.naturalGC.durationMs)), peakRssMiB: median(runs.map(d => mib(d.peakRss))),
            peakHeapMiB: median(runs.map(d => mib(d.peakHeap))) }
    }
    blocked.push({ mode, ...variants })
}
const big = { before: await read('before-100k-blocked-disk.json'), after: await read('after-100k-blocked-disk.json') }
const real = {}
for (const variant of ['before','after']) real[variant] = await Promise.all((variant === 'before' ? ['','-repeat2'] : ['-repeat2','-final']).map(suffix => read(`${variant}-real-disk-100k-2x${suffix}/result.json`)))
const realMedian = (variant, get) => median(real[variant].map(get))
const throughput = name => {
    const get = d => name === 'bulkCreate' ? d.bulkCreate.recordsPerSecond : d.operations.sampleCrud[name].requestsPerSecond
    const before = realMedian('before', get), after = realMedian('after', get)
    return `| ${name} | ${n(before)} | ${n(after)} | ${percent(before,after)} |`
}
const rows = big.before.phases.map((phase,i) => {
    const after = big.after.phases[i]
    return `| ${phase.name} | ${n(phase.acknowledgementMs)} | ${n(after.acknowledgementMs)} | ${n(phase.readyMs)} | ${n(after.readyMs)} |`
})
const heapBefore = mib(big.before.afterForcedGC.heapUsed), heapAfter = mib(big.after.afterForcedGC.heapUsed)
let report = `# Fire-and-forget storage comparison\n
Baseline: DB \`20897c1\`, Disk \`153bf88\` from committed dev sources. Current: uncommitted refactor on the same revisions. The baseline archive used adjacent DB/Disk directories, identical fixture/dependencies and the same diagnostic harness. Current controlled-run source fingerprint: \`${big.after.sourceFingerprint}\`.

Node ${big.after.node}; two CPUs available to this environment. All measurements are fresh processes, run sequentially. Controlled cases use one organization. Real-persistence cases use two worker processes/organizations, 50,000 base records each, 100,000 total, plus 1,000 CRUD samples per worker. No live application data was used.

## 100K controlled storage backlog\n
Disk execution was deliberately blocked through all measured phases. CRUD acknowledgement and index readiness do not include storage drain. Both versions ended with **${n(big.before.storageBacklog)} queued resources**. After deleting the records, retained heap measured with one explicit final GC fell from **${n(heapBefore)} MiB to ${n(heapAfter)} MiB (${percent(heapBefore,heapAfter)})**. This isolates retained DB state from equal adapter backlog, rather than attributing a faster drain to less memory.

Natural observed GC: ${big.before.naturalGC.count} collections / ${n(big.before.naturalGC.durationMs)} ms before; ${big.after.naturalGC.count} / ${n(big.after.naturalGC.durationMs)} ms after. Those counters exclude the explicit final GC. Sampled peak RSS: ${n(mib(big.before.peakRss))} → ${n(mib(big.after.peakRss))} MiB; peak heap: ${n(mib(big.before.peakHeap))} → ${n(mib(big.after.peakHeap))} MiB. A forced-GC retained-heap sample is not an assertion that production returns RSS to the OS immediately.

| Phase | Before ack ms | After ack ms | Before through index-ready ms | After through index-ready ms |
| --- | ---: | ---: | ---: | ---: |
${rows.join('\n')}

These are single 100K runs. Bulk create acknowledgement and update acknowledgement were slower in this pair, while index readiness, reads and deletes improved; do not infer a universal throughput gain from one run.

## Repeated 10K controls\n
Three runs per variant/mode; 10,000 base records plus 1,000 single CRUD samples. Values are medians. Retained heap is measured after deletion and explicit GC, with storage still blocked where configured.

| Mode | Before retained heap MiB | After retained heap MiB | Before natural GC ms | After natural GC ms | Before peak RSS MiB | After peak RSS MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
${blocked.map(d => `| ${d.mode} | ${n(d.before.retainedHeapMiB)} | ${n(d.after.retainedHeapMiB)} | ${n(d.before.naturalGcMs)} | ${n(d.after.naturalGcMs)} | ${n(d.before.peakRssMiB)} | ${n(d.after.peakRssMiB)} |`).join('\n')}

## Existing worker-affinity workload, real persistence\n
Two matched runs per variant. Timings end at CRUD acknowledgement/index readiness, independently of outstanding persistence work. Worker processes stop without waiting for persistence after capturing results, then their temporary fixtures are removed. A passed status covers CRUD/index correctness, not durability or a completely drained persistence queue.

| Operation | Before ops/s (median) | After ops/s (median) | Change |
| --- | ---: | ---: | ---: |
${['bulkCreate','create','readByUuid','indexedRead','update','delete'].map(throughput).join('\n')}

| Metric | Before (median) | After (median) |
| --- | ---: | ---: |
| Bulk create + in-memory index ready, seconds | ${n(realMedian('before',d=>d.createAndIndexMs/1000))} | ${n(realMedian('after',d=>d.createAndIndexMs/1000))} |
| Sum of worker peak RSS, MiB | ${n(realMedian('before',d=>mib(d.memory.workerPeakRssSumBytes)))} | ${n(realMedian('after',d=>mib(d.memory.workerPeakRssSumBytes)))} |
| Sum of observed worker GC durations, ms | ${n(realMedian('before',d=>d.gc.durationMs))} | ${n(realMedian('after',d=>d.gc.durationMs))} |
| Observed worker GC collections | ${n(realMedian('before',d=>d.gc.count))} | ${n(realMedian('after',d=>d.gc.count))} |
| Actual queued resource entries at workload end | ${n(realMedian('before',d=>d.diskRequestsAtEnd.outstandingRequests))} | ${n(realMedian('after',d=>d.diskRequestsAtEnd.outstandingRequests))} |

Summed worker peaks need not occur simultaneously; GC duration sums across processes. These small samples do not establish statistical significance. Actual file I/O remains independent: see filesystem counters in each raw result. Request submission/acceptance is never a completed file write or EBS IOPS. The first real-persistence pair did not collect baseline superseded/cancelled dispositions correctly; use the repeat2 files for those counters. Throughput, memory, GC and actual filesystem counts remain valid in both pairs. Historical runtime pending-storage counts used completion promises before this refactor; the table above uses adapter queue entries in both versions.

## Behavior and reproduction\n
DB has no storage completion Set, storage completion callbacks or persistence-dependent deleted-leaf cleanup. Every deleted leaf releases after its own index removal and handoff. Optional ports are no-ops when absent. Disk/Persistence queue state protects harvesting; a missing adapter adds no blocker. Disk reads cover queued writes/deletes and recheck concurrent mutations, including a delete that completes before an older file read returns. Adapter failures stay adapter-owned and visible; DB close finishes indexing/handoff without waiting for I/O.

Controlled child command:

\`\`\`sh
BENCH_RECORDS=100000 BENCH_MODE=blocked-persistence BENCH_OUTPUT=/tmp/result.json node --expose-gc test/benchmarks/diagnostics/storage-handoff.mjs
\`\`\`

Archived modes: \`blocked-disk\`, \`blocked-persistence\`, \`memory\`. Run the same new harness against archived baseline DB/Disk sources and current sources. The baseline needs the diagnostic script, fixture, test-support MemoryDisk and shared wait helper; dependencies are the same. For sequential repeated comparisons, use \`storage-handoff-comparison.mjs --before=<baseline DB checkout> --before-commit=<revision> --after=<current DB checkout> --repeats=3 --records=10000 --output=<directory>\`.

Real-persistence command: \`node test/benchmarks/diagnostics/worker-affinity.mjs --total-records=100000 --workers=2 --crud-operations=1000\`. Read counters and filesystem methods are instrumented after coalescing; GC uses Node PerformanceObserver. No production instrumentation was added.

[100K baseline](before-100k-blocked-disk.json) · [100K current](after-100k-blocked-disk.json) · [Real persistence baseline repeat2](before-real-disk-100k-2x-repeat2/result.json) · [Real persistence current final](after-real-disk-100k-2x-final/result.json).
`
await writeFile(`${directory}/comparison.md`, report)
await writeFile(`${directory}/comparison.json`, JSON.stringify({ blocked: blocked.map(({mode,before,after}) => ({ mode, before: { ...before, runs: undefined }, after: { ...after, runs: undefined } })),
    large: { retainedHeapBeforeMiB: heapBefore, retainedHeapAfterMiB: heapAfter, equalStorageBacklog: big.before.storageBacklog === big.after.storageBacklog } }, null, 2)+'\n')
console.log(`${directory}/comparison.md`)
