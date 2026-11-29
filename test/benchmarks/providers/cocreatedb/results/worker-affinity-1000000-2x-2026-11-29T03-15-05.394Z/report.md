# Worker organization affinity benchmark

Status: failed. Total records: 1,000,000; workers and organizations: 2; persistence mode: local; UUID mode: supplied. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 500,000 | 122361 |
| 2 | 000000000000000000000002 | 500,000 | 122362 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are then removed.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |


Bulk create → in-memory indexes ready: 0.00 s. In-memory index catch-up after bulk acknowledgement: 0.00 s. Pending index items at index-ready: not reached. Adapter-owned queued resource entries at index-ready: not sampled. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: not sampled%. Host memory average used: not sampled%; peak sampled used: not sampled%. Observed aggregate worker RSS peak: 4106.1 MiB. Sum of per-worker peak RSS values: 0.0 MiB; individual peaks may not be simultaneous.

Disk mode note: real local persistence adapter attached. Correctness: {"message":"Channel closed","stack":"Error [ERR_IPC_CHANNEL_CLOSED]: Channel closed\n    at target.send (node:internal/child_process:777:16)\n    at file:///home/ubuntu/Dev/CoCreateJS/modules/db/test/benchmarks/diagnostics/worker-affinity.mjs:314:15\n    at new Promise (<anonymous>)\n    at worker.rpc (file:///home/ubuntu/Dev/CoCreateJS/modules/db/test/benchmarks/diagnostics/worker-affinity.mjs:303:56)\n    at file:///home/ubuntu/Dev/CoCreateJS/modules/db/test/benchmarks/diagnostics/worker-affinity.mjs:581:45\n    at async Promise.all (index 1)\n    at async file:///home/ubuntu/Dev/CoCreateJS/modules/db/test/benchmarks/diagnostics/worker-affinity.mjs:561:5","workerId":2}.

## Capacity, recovery and operation outcomes

Configured request timeout: 0 ms; retry debounce: 2000 ms; observation limit: unlimited ms; no-progress watchdog: disabled ms; heartbeat timeout: 0 ms. Capacity is a retryable lifecycle signal. A timed-out create batch retains a stable operation ID and is checked on its worker before retrying.

| Outcome | Count |
| --- | ---: |
| Successful batches | 541 |
| Capacity signals | 14 |
| Retry attempts | 14 |
| Successful recoveries | 3 |
| Timed-out requests with verified outcomes | 0 |
| Timed-out mutations with unknown outcome | 0 |
| Unresponsive workers | 0 |
| Unexpected worker exits | 1 |
| Unrecoverable operational failures | 1 |
| Total debounce time (worker-ms) | 116694.5 |
| Total capacity pressure (worker-ms) | 416420.0 |
| Overlapping pressure time (wall-ms) | 213023.0 |

Per-worker recovery episodes, termination details, resource samples, queue progress and failure stacks are recorded in result.json and phase-snapshots.json. Worker liveness, successful DB acknowledgements and persistence completions have separate timestamps. Benchmark status is **failed**.

## Throughput and persistence progress

| Metric | Value |
| --- | ---: |
| Acknowledged records | 541,000 / 1,000,000 |
| Active records/s (capacity-pressure wall time excluded) | 3647.5 |
| Effective records/s (including recovery and debounce) | 1497.2 |
| Effective records/s per assigned worker/core | 748.6 |
| Aggregated active request records/s | 1096.5 |
| Time until all records acknowledged and indexed | not reached ms |
| Time until persistence drained | not waited; index-ready is the default endpoint |
| Persistence completions/s during ingestion | 4343.1 |
| Persistence completions/s during capacity recovery | 0.0 |
| Filesystem writes/s during ingestion | 113.0 |

The throughput timeline is retained in result.json. Set --wait-for-persistence-drain to measure full drain time; the default ends at index readiness and records the persistence backlog.

## Harvest and reload amplification at index readiness

| Metric | Value |
| --- | ---: |
| Trees harvested | 0 |
| Leaves harvested | 0 |
| Branches harvested | 0 |
| Tracked serialized payload bytes harvested | 0 |
| Harvested leaves without a tracked payload size | 0 |
| Harvested branches without a tracked payload size | 0 |
| Reloaded harvested leaves | 0 |
| Reloaded harvested branches | 0 |
| Reloaded payload bytes | 0 |
| Leaf reload ratio | n/a |
| Branch reload ratio | n/a |
| Reloaded leaves subsequently rewritten | 0 |
| Reloaded branches subsequently rewritten | 0 |
| Rewritten serialized payload bytes | 0 |
| Correlated reload duration (ms) | 0.00 |
| Still awaiting reload | 0 leaves, 0 branches |
| Harvested item IDs retained for correlation | 0 |

Harvested bytes estimate the serialized in-memory payload at eviction, not heap bytes. Items without an estimate are listed explicitly. A reload is counted only when a successful leaf or branch hydration matches an item recorded as harvested. A rewrite is counted after such a reload when a corresponding persistence write is accepted or completed according to the adapter return contract; physical file I/O remains in filesystem counters. Reload duration includes adapter read, parsing and reconstruction; nested/concurrent timings can overlap, so their sum is not wall-clock time. Correlation retains IDs only for harvested items and items reloaded since harvest. The raw per-worker and per-primary values are in result.json and phase-snapshots.json.

Acknowledged-record throughput while workers are actively harvesting (the 75% of startup available-memory baseline): 549.3 records/s. This is sampled separately from the retry/debounce lifecycle that begins at 85% admission pressure and resumes acceptance at or below 80%.

## Storage accounting at in-memory index readiness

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


Create retries for memory-capacity responses: 14. The requester retries the same operation after each rejection, starting at 2,000 ms and doubling without a maximum delay, with plus-or-minus 20% jitter. DB admission remains closed until telemetry reaches 80% or lower. Cumulative retry wait: 84,106 ms. Worker heartbeat and no-progress watchdogs only log warnings; the run continues until manually stopped or the workload completes.

## Latest saved partial checkpoint

The run stopped before index-ready. Latest checkpoint: periodic during bulk-create at 321.38 seconds. Acknowledged creates: 528,000 of 1,000,000; pending index entries: 0; pending persistence entries: 776,330. Host memory used: 91.11%; host CPU busy: 71.79%. Per-worker queue and memory details are in phase-snapshots.json.