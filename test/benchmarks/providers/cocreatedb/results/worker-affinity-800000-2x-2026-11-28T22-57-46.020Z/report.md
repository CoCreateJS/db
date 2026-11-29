# Worker organization affinity benchmark

Status: passed. Total records: 800,000; workers and organizations: 2; persistence mode: local; UUID mode: supplied. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 400,000 | 69779 |
| 2 | 000000000000000000000002 | 400,000 | 69780 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are then removed.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 800 | 800000 | 246175.73 | 3.2 | 3249.7 | 559.401 | 895.966 | 1897.44 |

Bulk create → in-memory indexes ready: 259.81 s. In-memory index catch-up after bulk acknowledgement: 1.90 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 1179608. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 94.53%. Host memory average used: 71.05%; peak sampled used: 90.56%. Observed aggregate worker RSS peak: 5855.3 MiB. Sum of per-worker peak RSS values: 6180.5 MiB; individual peaks may not be simultaneous.

Disk mode note: real local persistence adapter attached. Correctness: {"uuidModeVerified":true,"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":"not run; workload ends at index-ready"}.

## Capacity, recovery and operation outcomes

Configured request timeout: 120000 ms; retry debounce: 2000 ms; observation limit: unlimited ms; no-progress watchdog: 120000 ms; heartbeat timeout: 15000 ms. Capacity is a retryable lifecycle signal. A timed-out create batch retains a stable operation ID and is checked on its worker before retrying.

| Outcome | Count |
| --- | ---: |
| Successful batches | 800 |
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
| Acknowledged records | 800,000 / 800,000 |
| Active records/s (capacity-pressure wall time excluded) | 3249.7 |
| Effective records/s (including recovery and debounce) | 3249.7 |
| Effective records/s per assigned worker/core | 1624.9 |
| Aggregated active request records/s | 1787.7 |
| Time until all records acknowledged and indexed | 259810.4 ms |
| Time until persistence drained | not waited; index-ready is the default endpoint |
| Persistence completions/s during ingestion | 522041.5 |
| Persistence completions/s during capacity recovery | not sampled |
| Filesystem writes/s during ingestion | 3476.5 |

The throughput timeline is retained in result.json. Set --wait-for-persistence-drain to measure full drain time; the default ends at index readiness and records the persistence backlog.

## Harvest and reload amplification at index readiness

| Metric | Value |
| --- | ---: |
| Trees harvested | 6 |
| Leaves harvested | 6 |
| Branches harvested | 16 |
| Tracked serialized payload bytes harvested | 5508 |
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
| Still awaiting reload | 6 leaves, 16 branches |
| Harvested item IDs retained for correlation | 22 |

Harvested bytes estimate the serialized in-memory payload at eviction, not heap bytes. Items without an estimate are listed explicitly. A reload is counted only when a successful leaf or branch hydration matches an item recorded as harvested. A rewrite is counted after such a reload when a corresponding persistence write is accepted or completed according to the adapter return contract; physical file I/O remains in filesystem counters. Reload duration includes adapter read, parsing and reconstruction; nested/concurrent timings can overlap, so their sum is not wall-clock time. Correlation retains IDs only for harvested items and items reloaded since harvest. The raw per-worker and per-primary values are in result.json and phase-snapshots.json.

Acknowledged-record throughput while workers are actively harvesting (the 75% memory-pressure baseline): 404772.0 records/s. This is sampled separately from the retry/debounce lifecycle that begins at the 95% admission threshold.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 800,006 | 0 | 0 | 770,049 | 384.74 |
| Index branch files | 718,466 | 293,724 | 0 | 409,557 | 2387.32 |
| Configuration files (roots + catalogs) | 814 | 800 | 0 | 2 | 1.94 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 29,973 | 29,959 | 29,957 | 14.37 |
| Index branch files | 15,197 | 15,187 | 15,185 | 25.64 |
| Configuration files (roots + catalogs) | 12 | 12 | 12 | 0.01 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.

## Storage accounting at workload end (before shutdown drain)

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 800,006 | 0 | 0 | 770,049 | 384.74 |
| Index branch files | 718,466 | 293,724 | 0 | 409,557 | 2387.32 |
| Configuration files (roots + catalogs) | 814 | 800 | 0 | 2 | 1.94 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 29,973 | 29,959 | 29,957 | 14.37 |
| Index branch files | 15,197 | 15,187 | 15,185 | 25.64 |
| Configuration files (roots + catalogs) | 12 | 12 | 12 | 0.01 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.


Create retries for memory-capacity responses: 0 (2,000 ms configured debounce; 0 ms cumulative retry delay across workers). Each retry preserves its operation ID; the worker ledger deduplicates in-flight and acknowledged batches.