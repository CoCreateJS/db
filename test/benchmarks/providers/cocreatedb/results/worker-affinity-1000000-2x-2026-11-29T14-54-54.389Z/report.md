# Worker organization affinity benchmark

Status: failed. Total records: 1,000,000; workers and organizations: 2; persistence mode: local; persistence root: /home/ubuntu/.cocreate/db/benchmarks/worker-affinity-1000000-2x-20261129T150000Z; UUID mode: supplied. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 500,000 | 190065 |
| 2 | 000000000000000000000002 | 500,000 | 190066 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are removed, while an explicitly configured persistence root is retained.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 1000 | 1000000 | 651203.42 | 1.5 | 1535.6 | 1257.864 | 1303.122 | 1390.36 |

Bulk create → in-memory indexes ready: 654.21 s. In-memory index catch-up after bulk acknowledgement: 1.39 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 566727. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: not sampled%. Host memory average used: not sampled%; peak sampled used: not sampled%. Observed aggregate worker RSS peak: 3828.4 MiB. Sum of per-worker peak RSS values: 0.0 MiB; individual peaks may not be simultaneous.

Disk mode note: real local persistence adapter attached. Correctness: {"message":"Memory capacity exceeded","stack":"Error: Memory capacity exceeded\n    at process.<anonymous> (file:///home/ubuntu/Dev/CoCreateJS/modules/db/test-support/worker-affinity-db.mjs:311:42)\n    at process.processTicksAndRejections (node:internal/process/task_queues:104:5)","workerId":1}.

## Capacity, recovery and operation outcomes

Configured request timeout: 0 ms; retry debounce: 3000 ms; observation limit: unlimited ms; no-progress watchdog: disabled ms; heartbeat timeout: 0 ms. Capacity is a retryable lifecycle signal. A timed-out create batch retains a stable operation ID and is checked on its worker before retrying.

| Outcome | Count |
| --- | ---: |
| Successful batches | 1000 |
| Capacity signals | 195 |
| Retry attempts | 195 |
| Successful recoveries | 6 |
| Timed-out requests with verified outcomes | 0 |
| Timed-out mutations with unknown outcome | 0 |
| Unresponsive workers | 0 |
| Unexpected worker exits | 0 |
| Unrecoverable operational failures | 1 |
| Total debounce time (worker-ms) | 585542.8 |
| Total capacity pressure (worker-ms) | 609894.0 |
| Overlapping pressure time (wall-ms) | 309694.0 |

Per-worker recovery episodes, termination details, resource samples, queue progress and failure stacks are recorded in result.json and phase-snapshots.json. Worker liveness, successful DB acknowledgements and persistence completions have separate timestamps. Benchmark status is **failed**.

## Throughput and persistence progress

| Metric | Value |
| --- | ---: |
| Acknowledged records | 1,000,000 / 1,000,000 |
| Active records/s (capacity-pressure wall time excluded) | 2928.2 |
| Effective records/s (including recovery and debounce) | 1535.6 |
| Effective records/s per assigned worker/core | 767.8 |
| Aggregated active request records/s | 1487.8 |
| Time until all records acknowledged and indexed | 654211.1 ms |
| Time until persistence drained | not waited; index-ready is the default endpoint |
| Persistence completions/s during ingestion | 4460.1 |
| Persistence completions/s during capacity recovery | 0.0 |
| Filesystem writes/s during ingestion | 1477.6 |

The throughput timeline is retained in result.json. Set --wait-for-persistence-drain to measure full drain time; the default ends at index readiness and records the persistence backlog.

## Harvest and reload amplification at index readiness

| Metric | Value |
| --- | ---: |
| Trees harvested | 8 |
| Leaves harvested | 604006 |
| Branches harvested | 320618 |
| Tracked serialized payload bytes harvested | 915549181 |
| Harvested leaves without a tracked payload size | 0 |
| Harvested branches without a tracked payload size | 0 |
| Reloaded harvested leaves | 0 |
| Reloaded harvested branches | 0 |
| Reloaded payload bytes | 0 |
| Leaf reload ratio | 0.00% |
| Branch reload ratio | 0.00% |
| Reloaded leaves subsequently rewritten | 0 |
| Reloaded branches subsequently rewritten | 0 |
| Rewritten serialized payload bytes | 0 |
| Correlated reload duration (ms) | 0.00 |
| Still awaiting reload | 199984 leaves, 16 branches |
| Harvested item IDs retained for correlation | 200000 |

Harvested bytes estimate the serialized in-memory payload at eviction, not heap bytes. Items without an estimate are listed explicitly. A reload is counted only when a successful leaf or branch hydration matches an item recorded as harvested. A rewrite is counted after such a reload when a corresponding persistence write is accepted or completed according to the adapter return contract; physical file I/O remains in filesystem counters. Reload duration includes adapter read, parsing and reconstruction; nested/concurrent timings can overlap, so their sum is not wall-clock time. Correlation retains IDs only for harvested items and items reloaded since harvest. The raw per-worker and per-primary values are in result.json and phase-snapshots.json.

Acknowledged-record throughput while workers are actively harvesting (the 75% of startup available-memory baseline): 570.3 records/s. This is sampled separately from the retry/debounce lifecycle that begins at 80% admission pressure and resumes acceptance at or below 75%.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 1,000,006 | 0 | 0 | 369,892 | 480.98 |
| Index branch files | 907,040 | 374,999 | 0 | 196,833 | 3078.97 |
| Configuration files (roots + catalogs) | 1,012 | 992 | 0 | 2 | 2.42 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 630,144 | 630,124 | 630,114 | 303.00 |
| Index branch files | 335,208 | 335,208 | 335,208 | 573.24 |
| Configuration files (roots + catalogs) | 18 | 18 | 18 | 0.02 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.

## Storage accounting at workload end (before shutdown drain)

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 0 | 0 | 0 | 0 | 0.00 |
| Index branch files | 0 | 0 | 0 | 0 | 0.00 |
| Configuration files (roots + catalogs) | 0 | 0 | 0 | 0 | 0.00 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 0 | 0 | 0 | 0.00 |
| Index branch files | 0 | 0 | 0 | 0.00 |
| Configuration files (roots + catalogs) | 0 | 0 | 0 | 0.00 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.


Create retries for memory-capacity responses: 195. The requester retries the same operation every 3,000 ms after each rejection, with no jitter or exponential increase. DB admission remains closed until telemetry reaches 75% or lower. Cumulative retry wait: 585,000 ms. Worker heartbeat and no-progress watchdogs only log warnings; the run continues until manually stopped or the workload completes.

## Latest saved index-ready validation failure

Index-ready was reached, but post-run validation failed. Latest checkpoint: failed during index-ready at 663.71 seconds. Acknowledged creates: 1,000,000 of 1,000,000; pending index entries: 0; pending persistence entries: 557,659. Host memory used: 87.24%; host CPU busy: 99.50%. Per-worker queue and memory details are in phase-snapshots.json.