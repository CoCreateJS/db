# Worker organization affinity benchmark

Status: passed. Total records: 10,000; workers and organizations: 2; persistence mode: local; UUID mode: generated. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 5,000 | 84279 |
| 2 | 000000000000000000000002 | 5,000 | 84280 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are then removed.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 10 | 10000 | 2362.03 | 4.2 | 4233.7 | 388.192 | 562.920 | 42.00 |
| create | 100 | 100 | 399.84 | 250.1 | 250.1 | 7.521 | 17.895 | 10.38 |
| readByUuid | 100 | 100 | 143.85 | 695.2 | 695.2 | 2.630 | 5.963 | 0.00 |
| indexedRead | 100 | 100 | 193.93 | 515.6 | 515.6 | 3.376 | 6.244 | 0.00 |
| update | 100 | 100 | 213.50 | 468.4 | 468.4 | 3.881 | 6.612 | 8.15 |
| delete | 100 | 100 | 323.39 | 309.2 | 309.2 | 6.327 | 9.700 | 9.34 |
| overall | 510 | 10500 | 3636.53 | 140.2 | 2887.4 | - | - | 69.87 |

Bulk create → in-memory indexes ready: 2.43 s. In-memory index catch-up after bulk acknowledgement: 0.04 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 14721. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 98.98%. Host memory average used: 26.02%; peak sampled used: 27.25%. Observed aggregate worker RSS peak: 411.5 MiB. Sum of per-worker peak RSS values: 401.1 MiB; individual peaks may not be simultaneous.

Disk mode note: real local persistence adapter attached. Correctness: {"uuidModeVerified":true,"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":true}.

## Capacity, recovery and operation outcomes

Configured request timeout: 120000 ms; retry debounce: 2000 ms; observation limit: unlimited ms; no-progress watchdog: 120000 ms; heartbeat timeout: 15000 ms. Capacity is a retryable lifecycle signal. A timed-out create batch retains a stable operation ID and is checked on its worker before retrying.

| Outcome | Count |
| --- | ---: |
| Successful batches | 10 |
| Capacity signals | 0 |
| Retry attempts | 0 |
| Successful recoveries | 0 |
| Timed-out requests with verified outcomes | 0 |
| Timed-out mutations with unknown outcome | 0 |
| Unresponsive workers | 0 |
| Unexpected worker exits | 0 |
| Unrecoverable operational failures | 0 |
| Total debounce time (worker-ms) | 0.0 |
| Total capacity pressure (worker-ms) | 0.0 |
| Overlapping pressure time (wall-ms) | 0.0 |

Per-worker recovery episodes, termination details, resource samples, queue progress and failure stacks are recorded in result.json and phase-snapshots.json. Worker liveness, successful DB acknowledgements and persistence completions have separate timestamps. Benchmark status is **passed**.

## Throughput and persistence progress

| Metric | Value |
| --- | ---: |
| Acknowledged records | 10,000 / 10,000 |
| Active records/s (capacity-pressure wall time excluded) | 4233.7 |
| Effective records/s (including recovery and debounce) | 4233.7 |
| Effective records/s per assigned worker/core | 2116.8 |
| Aggregated active request records/s | 2576.3 |
| Time until all records acknowledged and indexed | 2432.3 ms |
| Time until persistence drained | not waited; index-ready is the default endpoint |
| Persistence completions/s during ingestion | 6890.1 |
| Persistence completions/s during capacity recovery | not sampled |
| Filesystem writes/s during ingestion | 169.9 |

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

Acknowledged-record throughput while workers are actively harvesting (the 75% memory-pressure baseline): not sampled records/s. This is sampled separately from the retry/debounce lifecycle that begins at 90% admission pressure and resumes acceptance at or below 85%.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 10,006 | 0 | 0 | 9,571 | 4.79 |
| Index branch files | 6,396 | 1,232 | 0 | 5,148 | 12.52 |
| Configuration files (roots + catalogs) | 24 | 12 | 0 | 2 | 0.03 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 463 | 443 | 435 | 0.21 |
| Index branch files | 16 | 16 | 16 | 0.00 |
| Configuration files (roots + catalogs) | 10 | 10 | 10 | 0.00 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.

## Storage accounting at workload end (before shutdown drain)

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 10,206 | 200 | 0 | 7,272 | 4.89 |
| Index branch files | 16,970 | 11,732 | 0 | 4,420 | 55.45 |
| Configuration files (roots + catalogs) | 226 | 213 | 0 | 2 | 0.51 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 2,749 | 2,739 | 2,734 | 1.31 |
| Index branch files | 834 | 823 | 818 | 1.44 |
| Configuration files (roots + catalogs) | 11 | 11 | 11 | 0.01 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.


Create retries for memory-capacity responses: 0 (2,000 ms configured debounce; 0 ms cumulative retry delay across workers). Each retry preserves its operation ID; the worker ledger deduplicates in-flight and acknowledged batches.