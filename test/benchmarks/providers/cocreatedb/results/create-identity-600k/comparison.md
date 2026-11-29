# Creation UUID and persistence investigation

All six cases passed. Each has 600,000 base records across 2 workers/organizations, batches of 1000, then 100 requests per CRUD operation per worker. Node v24.18.0; available CPUs: 2. Worker heap: 4096 MiB; thread pool: 4. Production-source fingerprint: `0c9c99a6f0ece54b9ea097295d8970a6db829a503a8e8fcce6fd7d794b671dfb`.

Source fixture hashes match across cases. Both UUID modes use the same transport payload: in generated mode the worker sets the fixture UUID to null just before DB.send, leaving all other data and the object shape intact. DB generates UUIDs and the runner retains only the IDs needed for subsequent checks. Fixture `_id` values remain externally supplied in both modes. Input counters assert which path DB received. A prior generated-memory pilot using property deletion is preserved separately and excluded.

## Findings from the implementation

The normal generated-UUID path already skipped existence checks. The benchmark supplied deterministic UUIDs, so its one leaf.access per fresh object was an awaited external-identity preflight, not an index write. The null-UUID lower-level/upsert path was incorrectly marked supplied even after generating a UUID; that is fixed.

Known identities are checked without I/O using resident leaves, latest queued leaf operations and positive membership in already-resident root indexes. The root-index probe never hydrates branches. Cached-index misses cannot prove global absence, so unknown supplied IDs retain the authoritative provider.has check. Cold duplicates in another primary remain protected. Known _id duplicates are rejected before cold _id index traversal.

CRUD awaits external-UUID preflight before creating leaves or acknowledging. These are asynchronous filesystem calls, not synchronous fs.accessSync calls. Default Disk also serves its own queued state before physical access. Generated UUIDs do not need this preflight.

## 600K ingestion and physical access

| UUID source | Persistence | Ack seconds | Ack records/s | Index-ready seconds | Leaf has requests | Leaf fs.access calls | All filesystem calls started at ready | Pending resources at ready |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| supplied | disabled | 89.19 | 6,727.15 | 89.2 | 0 | 0 | 0 | 0 |
| generated | disabled | 96.33 | 6,228.88 | 96.33 | 0 | 0 | 0 | 0 |
| supplied | noop | 104.67 | 5,732.32 | 104.68 | 600,000 | 0 | 0 | 0 |
| generated | noop | 108.03 | 5,554.24 | 108.03 | 0 | 0 | 0 | 0 |
| supplied | local | 164.28 | 3,652.41 | 166.67 | 600,000 | 600,000 | 626,644 | 905,058 |
| generated | local | 135.64 | 4,423.61 | 137.45 | 0 | 0 | 30,316 | 903,212 |

With real persistence, generated UUIDs changed bulk acknowledgement time by -17.4% and index-ready time by -17.5% versus supplied UUIDs. Filesystem existence probes fell from 600,000 to 0. Missing-file access failures (ENOENT) are normal negative existence checks, not failed persistence writes. Each supplied/local worker checks 300,000 base IDs.

## CPU, memory and backlog

| UUID source | Persistence | Worker CPU seconds through index-ready | Worker CPU / available worker capacity % | Host CPU busy % | Host I/O wait % | Peak sampled worker RSS MiB | Observed GC ms | Trees harvested | Pending resources at end |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| supplied | disabled | 160.25 | 89.83 | 99.52 | 0 | 3,383.57 | 13,694.26 | 0 | 0 |
| generated | disabled | 170.53 | 88.51 | 99.56 | 0.05 | 3,359.62 | 14,654.84 | 0 | 0 |
| supplied | noop | 190.47 | 90.98 | 99.76 | 0 | 3,334.5 | 14,398.85 | 0 | 0 |
| generated | noop | 196.22 | 90.81 | 99.87 | 0 | 3,356.16 | 14,870.28 | 0 | 0 |
| supplied | local | 301.8 | 90.54 | 99.9 | 0.02 | 5,357.35 | 22,759.66 | 6 | 897,836 |
| generated | local | 228.43 | 83.1 | 99.86 | 0.02 | 5,172.5 | 20,011.51 | 6 | 896,700 |

Worker CPU counters include DB processing, worker IPC and measurement work, excluding the driver. Host CPU and I/O-wait averages cover the full workload. GC duration sums across processes. Peak RSS is sampled; individual worker peaks need not coincide. Storage backlog is not a count of writes completed or eliminated.

## CRUD request throughput after ingestion

Each operation runs sequentially within each worker and concurrently across workers. Rates include driver/worker IPC. Index catch-up is outside request acknowledgement timing. Real persistence may still be working on the bulk backlog during these phases.

| UUID source | Persistence | Create req/s | UUID read req/s | Indexed read req/s | Update req/s | Delete req/s |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| supplied | disabled | 1,714.82 | 1,964 | 1,635.94 | 1,941.46 | 1,229.69 |
| generated | disabled | 1,686.97 | 2,639.04 | 1,936.77 | 1,823.36 | 1,074.05 |
| supplied | noop | 276.32 | 3,991.2 | 2,080.21 | 1,353.25 | 265.96 |
| generated | noop | 268.31 | 3,490.82 | 1,713.71 | 1,066.03 | 264.15 |
| supplied | local | 152.12 | 868.02 | 640.78 | 460.65 | 188.24 |
| generated | local | 193.37 | 851.08 | 626.23 | 567.16 | 177.08 |

## Attribution and limits

For supplied UUIDs, local versus no-op compares real access/write queues and their memory/GC contention while preserving persistence-backed index serialization and handoff instrumentation. For generated UUIDs that comparison has no leaf existence requests, so any remaining local slowdown cannot be blamed on those checks. Disabled versus no-op also includes the cost of the persistence-backed index tier, serialization and handoff bookkeeping; it is not a disk-only comparison.

Generated/local acknowledgement takes 27.61 seconds longer (25.6%) than generated/no-op despite making zero existence checks. Supplied/local takes 59.61 seconds longer than supplied/no-op. Local CPU is approximately 99.86% busy with 0.02% sampled I/O wait; generated/local still ends with 896,700 pending resources. These observations show substantial shared CPU, queue-memory and storage-work overhead beyond awaited identity checks. Low I/O wait does not establish that storage has spare capacity, and these runs do not isolate a precise contribution from each resource.

Generated versus supplied cases include UUID generation cost and may change UUID tie ordering in index nodes. Required checks and I/O contention interact: preflight waits can be prolonged by queued writes, CPU saturation and GC. Existence-request latencies overlap within batches and include event-loop scheduling; their sum is neither wall time nor disk service time. The matched controls identify pathways and scale of differences, not an exact additive decomposition or statistical estimate. One trial per case, no OS cache reset, and run order remain limitations.

Routine memory/CPU sampling and five-second checkpoints now read O(primary-count) queue totals. Older benchmarks enumerated every queued leaf/branch each second; their timings have additional profiling overhead. Do not attribute changes from the historical 600K runs solely to DB code. Full per-kind queue scans remain at explicit phase boundaries, and counters are marked when detailed breakdowns are unmeasured.

Each run ends after acknowledgement/index and CRUD validation, without waiting for storage to drain. Filesystem API counts are after coalescing, not EBS IOPS or fsync durability. Faster indexing may leave a larger disk backlog because the writer had less wall-clock time to run. This experiment makes no durable-ingest throughput claim.

## Remaining awaited persistence paths

- Organization roots and Tree catalogs are read on first hydration, not once per new object.
- Cold UUID/query reads await the requested data; resident reads do not perform persistence acquisition.
- A restored Tree can require an _id index lookup to validate an unknown external identity.
- Cold updates/deletes may need old index positions hydrated to apply correct deltas. Repeated resident-leaf lookups do not imply repeated disk reads.
- Post-index leaf/branch/config writes and deletes remain fire-and-forget. No storage completion wait was added to CRUD or indexing.

Regression tests cover generated and null UUIDs, known resident/indexed/queued duplicates, queued deletion, required/awaited external checks, cold cross-primary duplication, and early _id rejection. No new negative cache, identity registry, trust flag or weakened duplicate policy was introduced.

After profiling, the early _id duplicate check received a non-null guard so restored legacy documents without _id cannot prevent generation of new identities. All benchmark fixtures supply non-null _id values, so this guard does not change the profiled path. The exact profiled manager source is retained in [benchmarked-manager.js.txt](benchmarked-manager.js.txt); the final guard is covered by a separate regression test and a smaller post-profile smoke run. The recorded source fingerprint describes the six 600K runs, before that guard.

## Raw results and reproduction

```sh
node test/benchmarks/diagnostics/create-identity.mjs --total-records=600000 --workers=2 --crud-operations=100
# One case:
BENCH_PERSISTENCE=local node test/benchmarks/diagnostics/worker-affinity.mjs --total-records=600000 --workers=2 --crud-operations=100 --id-mode=generated
```

- [supplied-disabled](supplied-disabled/result.json) · [per-case report](supplied-disabled/report.md)
- [generated-disabled](generated-disabled/result.json) · [per-case report](generated-disabled/report.md)
- [supplied-noop](supplied-noop/result.json) · [per-case report](supplied-noop/report.md)
- [generated-noop](generated-noop/result.json) · [per-case report](generated-noop/report.md)
- [supplied-local](supplied-local/result.json) · [per-case report](supplied-local/report.md)
- [generated-local](generated-local/result.json) · [per-case report](generated-local/report.md)
