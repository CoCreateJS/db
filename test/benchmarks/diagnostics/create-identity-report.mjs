import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
const directory = resolve(process.argv[2] ?? 'test/benchmarks/providers/cocreatedb/results/create-identity-600k')
const cases = []
for (const persistence of ['disabled', 'noop', 'local']) for (const ids of ['supplied', 'generated']) {
    const name = `${ids}-${persistence}`
    const d = JSON.parse(await readFile(resolve(directory, name, 'result.json'), 'utf8'))
    assert.equal(d.status, 'passed', name)
    assert.equal(d.correctness.uuidModeVerified, true, name)
    if (ids === 'generated') assert.match(d.uuidSource, /clears fixture uuid to null/, 'Exclude the earlier delete-transform pilot')
    const cpuAtReady = d.indexDrainByWorker.reduce((sum,w) => sum + w.cpuUsage.user + w.cpuUsage.system, 0)/1e6
    cases.push({ name, ids, persistence, result: d,
        sourceFingerprint: d.runContext.sourceFingerprint,
        fixtureHashes: d.bulkCreate.workers.map(w => w.fixtureHash),
        acknowledgementSeconds: d.bulkCreate.acknowledgementWallMs/1000,
        readySeconds: d.createAndIndexMs/1000,
        bulkCreateRecordsPerSecond: d.bulkCreate.recordsPerSecond,
        existenceRequests: d.uuidExistence.checksAtIndexReady,
        leafFilesystemAccess: d.uuidExistence.physicalAccessAtIndexReady,
        filesystemCallsAtReady: Object.values(d.filesystemAtIndexReady).reduce((sum,r)=>sum+r.startedCalls,0),
        leafWritesCompletedAtReady: d.filesystemAtIndexReady['leaf.writeFile']?.completedCalls ?? 0,
        branchWritesCompletedAtReady: d.filesystemAtIndexReady['branch.writeFile']?.completedCalls ?? 0,
        pendingAtReady: d.pendingPersistenceAtIndexReady,
        pendingAtEnd: d.finalWorkers.reduce((sum,w)=>sum+w.pendingPersistenceCount,0),
        workerCpuSecondsAtReady: cpuAtReady,
        workerCpuCapacityPercentAtReady: cpuAtReady/(d.createAndIndexMs/1000*d.workerCount)*100,
        hostBusyPercent: d.hostCpu.averageBusyPercentAcrossLogicalCpus,
        hostIowaitPercent: d.hostCpu.averageIowaitPercent,
        peakObservedWorkerRssMiB: d.memory.aggregatePeakObservedRssBytes/1048576,
        gcMs: d.gc.durationMs,
        harvestedTrees: d.finalWorkers.reduce((sum,w)=>sum+w.dbMemory.treesHarvested,0) })
}
const reference=cases[0]
for (const c of cases) {
    assert.equal(c.sourceFingerprint,reference.sourceFingerprint,'Matched production source')
    assert.deepEqual(c.fixtureHashes,reference.fixtureHashes,'Matched source fixture before clearing UUID')
    assert.equal(c.result.totalRecords,reference.result.totalRecords)
    assert.equal(c.result.crudOperationsPerOrganization,reference.result.crudOperationsPerOrganization)
    assert.equal(c.result.workerCount,reference.result.workerCount)
}
const n = value => value.toLocaleString('en-US',{maximumFractionDigits:2})
const get = (ids,mode)=>cases.find(c=>c.ids===ids&&c.persistence===mode)
const supplied=get('supplied','local'), generated=get('generated','local')
const percent=(a,b)=>((b/a-1)*100).toFixed(1)+'%'
const crudNames=['create','readByUuid','indexedRead','update','delete']
let report = `# Creation UUID and persistence investigation\n
All six cases passed. Each has ${reference.result.totalRecords.toLocaleString()} base records across ${reference.result.workerCount} workers/organizations, batches of ${reference.result.batchSize}, then ${reference.result.crudOperationsPerOrganization} requests per CRUD operation per worker. Node ${reference.result.node}; available CPUs: ${reference.result.host.availableParallelism}. Worker heap: ${reference.result.runContext.workerHeapMb} MiB; thread pool: ${reference.result.runContext.uvThreadpoolSize}. Production-source fingerprint: \`${reference.sourceFingerprint}\`.

Source fixture hashes match across cases. Both UUID modes use the same transport payload: in generated mode the worker sets the fixture UUID to null just before db.execute, leaving all other data and the object shape intact. DB generates UUIDs and the runner retains only the IDs needed for subsequent checks. Fixture \`_id\` values remain externally supplied in both modes. Input counters assert which path DB received. A prior generated-memory pilot using property deletion is preserved separately and excluded.

## Findings from the implementation\n
The normal generated-UUID path already skipped existence checks. The benchmark supplied deterministic UUIDs, so its one leaf.access per fresh object was an awaited external-identity preflight, not an index write. The null-UUID lower-level/upsert path was incorrectly marked supplied even after generating a UUID; that is fixed.

Known identities are checked without I/O using resident leaves, latest queued leaf operations and positive membership in already-resident root indexes. The root-index probe never hydrates branches. Cached-index misses cannot prove global absence, so unknown supplied IDs retain the authoritative provider.has check. Cold duplicates in another primary remain protected. Known _id duplicates are rejected before cold _id index traversal.

CRUD awaits external-UUID preflight before creating leaves or acknowledging. These are asynchronous filesystem calls, not synchronous fs.accessSync calls. Default Disk also serves its own queued state before physical access. Generated UUIDs do not need this preflight.

## 600K ingestion and physical access\n
| UUID source | Persistence | Ack seconds | Ack records/s | Index-ready seconds | Leaf has requests | Leaf fs.access calls | All filesystem calls started at ready | Pending resources at ready |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
${cases.map(c=>`| ${c.ids} | ${c.persistence} | ${n(c.acknowledgementSeconds)} | ${n(c.bulkCreateRecordsPerSecond)} | ${n(c.readySeconds)} | ${n(c.existenceRequests)} | ${n(c.leafFilesystemAccess)} | ${n(c.filesystemCallsAtReady)} | ${n(c.pendingAtReady)} |`).join('\n')}

With real persistence, generated UUIDs changed bulk acknowledgement time by ${percent(supplied.acknowledgementSeconds,generated.acknowledgementSeconds)} and index-ready time by ${percent(supplied.readySeconds,generated.readySeconds)} versus supplied UUIDs. Filesystem existence probes fell from ${n(supplied.leafFilesystemAccess)} to ${n(generated.leafFilesystemAccess)}. Missing-file access failures (ENOENT) are normal negative existence checks, not failed persistence writes. Each supplied/local worker checks ${n(supplied.leafFilesystemAccess/reference.result.workerCount)} base IDs.

## CPU, memory and backlog\n
| UUID source | Persistence | Worker CPU seconds through index-ready | Worker CPU / available worker capacity % | Host CPU busy % | Host I/O wait % | Peak sampled worker RSS MiB | Observed GC ms | Trees harvested | Pending resources at end |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
${cases.map(c=>`| ${c.ids} | ${c.persistence} | ${n(c.workerCpuSecondsAtReady)} | ${n(c.workerCpuCapacityPercentAtReady)} | ${n(c.hostBusyPercent)} | ${n(c.hostIowaitPercent)} | ${n(c.peakObservedWorkerRssMiB)} | ${n(c.gcMs)} | ${n(c.harvestedTrees)} | ${n(c.pendingAtEnd)} |`).join('\n')}

Worker CPU counters include DB processing, worker IPC and measurement work, excluding the driver. Host CPU and I/O-wait averages cover the full workload. GC duration sums across processes. Peak RSS is sampled; individual worker peaks need not coincide. Storage backlog is not a count of writes completed or eliminated.

## CRUD request throughput after ingestion\n
Each operation runs sequentially within each worker and concurrently across workers. Rates include driver/worker IPC. Index catch-up is outside request acknowledgement timing. Real persistence may still be working on the bulk backlog during these phases.

| UUID source | Persistence | Create req/s | UUID read req/s | Indexed read req/s | Update req/s | Delete req/s |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
${cases.map(c=>`| ${c.ids} | ${c.persistence} | ${crudNames.map(name=>n(c.result.operations.sampleCrud[name].requestsPerSecond)).join(' | ')} |`).join('\n')}

## Attribution and limits\n
For supplied UUIDs, local versus no-op compares real access/write queues and their memory/GC contention while preserving persistence-backed index serialization and handoff instrumentation. For generated UUIDs that comparison has no leaf existence requests, so any remaining local slowdown cannot be blamed on those checks. Disabled versus no-op also includes the cost of the persistence-backed index tier, serialization and handoff bookkeeping; it is not a disk-only comparison.

Generated/local acknowledgement takes ${n(generated.acknowledgementSeconds-get('generated','noop').acknowledgementSeconds)} seconds longer (${percent(get('generated','noop').acknowledgementSeconds,generated.acknowledgementSeconds)}) than generated/no-op despite making zero existence checks. Supplied/local takes ${n(supplied.acknowledgementSeconds-get('supplied','noop').acknowledgementSeconds)} seconds longer than supplied/no-op. Local CPU is approximately ${n(generated.hostBusyPercent)}% busy with ${n(generated.hostIowaitPercent)}% sampled I/O wait; generated/local still ends with ${n(generated.pendingAtEnd)} pending resources. These observations show substantial shared CPU, queue-memory and storage-work overhead beyond awaited identity checks. Low I/O wait does not establish that storage has spare capacity, and these runs do not isolate a precise contribution from each resource.

Generated versus supplied cases include UUID generation cost and may change UUID tie ordering in index nodes. Required checks and I/O contention interact: preflight waits can be prolonged by queued writes, CPU saturation and GC. Existence-request latencies overlap within batches and include event-loop scheduling; their sum is neither wall time nor disk service time. The matched controls identify pathways and scale of differences, not an exact additive decomposition or statistical estimate. One trial per case, no OS cache reset, and run order remain limitations.

Routine memory/CPU sampling and five-second checkpoints now read O(primary-count) queue totals. Older benchmarks enumerated every queued leaf/branch each second; their timings have additional profiling overhead. Do not attribute changes from the historical 600K runs solely to DB code. Full per-kind queue scans remain at explicit phase boundaries, and counters are marked when detailed breakdowns are unmeasured.

Each run ends after acknowledgement/index and CRUD validation, without waiting for storage to drain. Filesystem API counts are after coalescing, not EBS IOPS or fsync durability. Faster indexing may leave a larger disk backlog because the writer had less wall-clock time to run. This experiment makes no durable-ingest throughput claim.

## Remaining awaited persistence paths\n
- Organization roots and Tree catalogs are read on first hydration, not once per new object.
- Cold UUID/query reads await the requested data; resident reads do not perform persistence acquisition.
- A restored Tree can require an _id index lookup to validate an unknown external identity.
- Cold updates/deletes may need old index positions hydrated to apply correct deltas. Repeated resident-leaf lookups do not imply repeated disk reads.
- Post-index roots/root/branch/leaf writes and deletes remain fire-and-forget. No storage completion wait was added to CRUD or indexing.

Regression tests cover generated and null UUIDs, known resident/indexed/queued duplicates, queued deletion, required/awaited external checks, cold cross-primary duplication, and early _id rejection. No new negative cache, identity registry, trust flag or weakened duplicate policy was introduced.

After profiling, the early _id duplicate check received a non-null guard so restored legacy documents without _id cannot prevent generation of new identities. All benchmark fixtures supply non-null _id values, so this guard does not change the profiled path. The exact profiled manager source is retained in [benchmarked-manager.js.txt](benchmarked-manager.js.txt); the final guard is covered by a separate regression test and a smaller post-profile smoke run. The recorded source fingerprint describes the six 600K runs, before that guard.

## Raw results and reproduction\n
\`\`\`sh
node test/benchmarks/diagnostics/create-identity.mjs --total-records=600000 --workers=2 --crud-operations=100
# One case:
BENCH_PERSISTENCE=local node test/benchmarks/diagnostics/worker-affinity.mjs --total-records=600000 --workers=2 --crud-operations=100 --id-mode=generated
\`\`\`

${cases.map(c=>`- [${c.name}](${c.name}/result.json) · [per-case report](${c.name}/report.md)`).join('\n')}
`
await writeFile(resolve(directory,'comparison.md'),report)
await writeFile(resolve(directory,'comparison.json'),JSON.stringify(cases.map(({result,...data})=>data),null,2)+'\n')
await writeFile(resolve(directory,'matrix.json'),JSON.stringify(cases.map(({name,result})=>({name,result})),null,2)+'\n')
console.log(resolve(directory,'comparison.md'))
