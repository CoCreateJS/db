# Fire-and-forget storage comparison

Baseline: DB `20897c1`, Disk `153bf88` from committed dev sources. Current: uncommitted refactor on the same revisions. The baseline archive used adjacent DB/Disk directories, identical fixture/dependencies and the same diagnostic harness. Current controlled-run source fingerprint: `bc2b24f59118f4f4cfeacc18409a8f43781773fd45c1dae4a401f15b4e564823`.

Node v24.18.0; two CPUs available to this environment. All measurements are fresh processes, run sequentially. Controlled cases use one organization. Real-disk cases use two worker processes/organizations, 50,000 base records each, 100,000 total, plus 1,000 CRUD samples per worker. No live application data was used.

## 100K controlled storage backlog

Disk execution was deliberately blocked through all measured phases. CRUD acknowledgement and index readiness do not include storage drain. Both versions ended with **154,564 queued resources**. After deleting the records, retained heap measured with one explicit final GC fell from **575.1 MiB to 96.5 MiB (-83.2%)**. This isolates retained DB state from equal adapter backlog, rather than attributing a faster drain to less memory.

Natural observed GC: 213 collections / 3,369.2 ms before; 203 / 2,561.2 ms after. Those counters exclude the explicit final GC. Sampled peak RSS: 1,341.6 → 1,218.6 MiB; peak heap: 1,188.1 → 1,063.3 MiB. A forced-GC retained-heap sample is not an assertion that production returns RSS to the OS immediately.

| Phase | Before ack ms | After ack ms | Before through index-ready ms | After through index-ready ms |
| --- | ---: | ---: | ---: | ---: |
| bulkCreate | 3,522.6 | 3,638.6 | 22,210.8 | 21,184.1 |
| singleCreate | 126.1 | 127 | 300.8 | 277.6 |
| singleRead | 62.6 | 63 | 62.6 | 63 |
| singleUpdate | 115.7 | 114.2 | 167.6 | 163.7 |
| singleDelete | 47.4 | 51.6 | 338.7 | 374.6 |
| bulkDelete | 1,156.1 | 1,208.6 | 19,943.2 | 19,167.7 |

These are single 100K runs. Bulk create acknowledgement and update acknowledgement were slower in this pair, while index readiness, reads and deletes improved; do not infer a universal throughput gain from one run.

## Repeated 10K controls

Three runs per variant/mode; 10,000 base records plus 1,000 single CRUD samples. Values are medians. Retained heap is measured after deletion and explicit GC, with storage still blocked where configured.

| Mode | Before retained heap MiB | After retained heap MiB | Before natural GC ms | After natural GC ms | Before peak RSS MiB | After peak RSS MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| blocked-disk | 70.7 | 21.1 | 375.8 | 275.9 | 341.8 | 308.5 |
| blocked-persistence | 70.3 | 20.7 | 416.5 | 287 | 340.1 | 306.7 |
| memory | 11.2 | 11.2 | 261 | 232.9 | 278.8 | 264.3 |

## Existing worker-affinity workload, real disk

Two matched runs per variant. Timings end at CRUD acknowledgement/index readiness, independently of outstanding disk work. Worker processes stop without waiting for persistence after capturing results, then their temporary fixtures are removed. A passed status covers CRUD/index correctness, not durability or a completely drained disk queue.

| Operation | Before ops/s (median) | After ops/s (median) | Change |
| --- | ---: | ---: | ---: |
| bulkCreate | 4,038.8 | 4,094.6 | 1.4% |
| create | 170.2 | 174.6 | 2.6% |
| readByUuid | 789.1 | 868.9 | 10.1% |
| indexedRead | 491.3 | 539.5 | 9.8% |
| update | 562.3 | 596.3 | 6.0% |
| delete | 183.3 | 191.3 | 4.3% |

| Metric | Before (median) | After (median) |
| --- | ---: | ---: |
| Bulk create + in-memory index ready, seconds | 25.1 | 24.7 |
| Sum of worker peak RSS, MiB | 2,810.4 | 2,765.4 |
| Sum of observed worker GC durations, ms | 7,843.6 | 6,836.3 |
| Observed worker GC collections | 255 | 247.5 |
| Actual queued resource entries at workload end | 100,643 | 102,319 |

Summed worker peaks need not occur simultaneously; GC duration sums across processes. These small samples do not establish statistical significance. Actual file I/O remains independent: see filesystem counters in each raw result. Request submission/acceptance is never a completed file write or EBS IOPS. The first real-disk pair did not collect baseline superseded/cancelled dispositions correctly; use the repeat2 files for those counters. Throughput, memory, GC and actual filesystem counts remain valid in both pairs. Historical runtime pending-storage counts used completion promises before this refactor; the table above uses adapter queue entries in both versions.

## Behavior and reproduction

DB has no storage completion Set, storage completion callbacks or persistence-dependent deleted-leaf cleanup. Every deleted leaf releases after its own index removal and handoff. Optional ports are no-ops when absent. Disk/Persistence queue state protects harvesting; a missing adapter adds no blocker. Disk reads cover queued writes/deletes and recheck concurrent mutations, including a delete that completes before an older file read returns. Adapter failures stay adapter-owned and visible; DB close finishes indexing/handoff without waiting for I/O.

Controlled child command:

```sh
BENCH_RECORDS=100000 BENCH_MODE=blocked-disk BENCH_OUTPUT=/tmp/result.json node --expose-gc test/benchmarks/diagnostics/storage-handoff.mjs
```

Modes: `blocked-disk`, `blocked-persistence`, `memory`. Run the same new harness against archived baseline DB/Disk sources and current sources. The baseline needs the diagnostic script, fixture, test-support MemoryDisk and shared wait helper; dependencies are the same. For sequential repeated comparisons, use `storage-handoff-comparison.mjs --before=<baseline DB checkout> --before-commit=<revision> --after=<current DB checkout> --repeats=3 --records=10000 --output=<directory>`.

Real-disk command: `node test/benchmarks/diagnostics/worker-affinity.mjs --total-records=100000 --workers=2 --crud-operations=1000`. Read counters and filesystem methods are instrumented after coalescing; GC uses Node PerformanceObserver. No production instrumentation was added.

[100K baseline](before-100k-blocked-disk.json) · [100K current](after-100k-blocked-disk.json) · [Real disk baseline repeat2](before-real-disk-100k-2x-repeat2/result.json) · [Real disk current final](after-real-disk-100k-2x-final/result.json).
