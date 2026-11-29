# Worker organization affinity benchmark

Status: passed. Total records: 1,000,000; workers and organizations: 2; persistence mode: local; UUID mode: supplied. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 500,000 | 132759 |
| 2 | 000000000000000000000002 | 500,000 | 132760 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are then removed.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 1000 | 1000000 | 808415.49 | 1.2 | 1237.0 | 1539.277 | 770.819 | 173.00 |

Bulk create → in-memory indexes ready: 809.06 s. In-memory index catch-up after bulk acknowledgement: 0.17 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 153957. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 76.27%. Host memory average used: 78.07%; peak sampled used: 90.26%. Observed aggregate worker RSS peak: 3796.1 MiB. Sum of per-worker peak RSS values: 4310.0 MiB; individual peaks may not be simultaneous.

Disk mode note: real local persistence adapter attached. Correctness: {"uuidModeVerified":true,"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":"not run; workload ends at index-ready"}.

## Capacity, recovery and operation outcomes

Configured request timeout: 0 ms; retry debounce: 2000 ms; observation limit: unlimited ms; no-progress watchdog: disabled ms; heartbeat timeout: 0 ms. Capacity is a retryable lifecycle signal. A timed-out create batch retains a stable operation ID and is checked on its worker before retrying.

| Outcome | Count |
| --- | ---: |
| Successful batches | 1000 |
| Capacity signals | 43 |
| Retry attempts | 43 |
| Successful recoveries | 7 |
| Timed-out requests with verified outcomes | 0 |
| Timed-out mutations with unknown outcome | 0 |
| Unresponsive workers | 0 |
| Unexpected worker exits | 0 |
| Unrecoverable operational failures | 0 |
| Total debounce time (worker-ms) | 1012510.7 |
| Total capacity pressure (worker-ms) | 1016182.0 |
| Overlapping pressure time (wall-ms) | 542605.0 |

Per-worker recovery episodes, termination details, resource samples, queue progress and failure stacks are recorded in result.json and phase-snapshots.json. Worker liveness, successful DB acknowledgements and persistence completions have separate timestamps. Benchmark status is **passed**.

## Throughput and persistence progress

| Metric | Value |
| --- | ---: |
| Acknowledged records | 1,000,000 / 1,000,000 |
| Active records/s (capacity-pressure wall time excluded) | 3762.1 |
| Effective records/s (including recovery and debounce) | 1237.0 |
| Effective records/s per assigned worker/core | 618.5 |
| Aggregated active request records/s | 1900.0 |
| Time until all records acknowledged and indexed | 809056.1 ms |
| Time until persistence drained | not waited; index-ready is the default endpoint |
| Persistence completions/s during ingestion | 3597.9 |
| Persistence completions/s during capacity recovery | 5.4 |
| Filesystem writes/s during ingestion | 1705.0 |

The throughput timeline is retained in result.json. Set --wait-for-persistence-drain to measure full drain time; the default ends at index readiness and records the persistence backlog.

## Harvest and reload amplification at index readiness

| Metric | Value |
| --- | ---: |
| Trees harvested | 8 |
| Leaves harvested | 652006 |
| Branches harvested | 346018 |
| Tracked serialized payload bytes harvested | 988302665 |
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

Acknowledged-record throughput while workers are actively harvesting (the 75% of startup available-memory baseline): 478.9 records/s. This is sampled separately from the retry/debounce lifecycle that begins at 80% admission pressure and resumes acceptance at or below 75%.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 1,000,006 | 0 | 0 | 100,000 | 480.98 |
| Index branch files | 907,372 | 374,460 | 0 | 53,956 | 3081.13 |
| Configuration files (roots + catalogs) | 1,013 | 991 | 0 | 1 | 2.43 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 900,006 | 900,006 | 900,006 | 432.86 |
| Index branch files | 478,972 | 478,957 | 478,956 | 821.58 |
| Configuration files (roots + catalogs) | 21 | 21 | 21 | 0.03 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.

## Storage accounting at workload end (before shutdown drain)

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 1,000,006 | 0 | 0 | 100,000 | 480.98 |
| Index branch files | 907,372 | 374,460 | 0 | 53,956 | 3081.13 |
| Configuration files (roots + catalogs) | 1,013 | 991 | 0 | 1 | 2.43 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 900,006 | 900,006 | 900,006 | 432.86 |
| Index branch files | 478,972 | 478,957 | 478,956 | 821.58 |
| Configuration files (roots + catalogs) | 21 | 21 | 21 | 0.03 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.


Create retries for memory-capacity responses: 43. The requester retries the same operation after each rejection, starting at 2,000 ms and doubling without a maximum delay, with plus-or-minus 20% jitter. DB admission remains closed until telemetry reaches 75% or lower. Cumulative retry wait: 1,012,436 ms. Worker heartbeat and no-progress watchdogs only log warnings; the run continues until manually stopped or the workload completes.