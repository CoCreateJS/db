# Worker organization affinity benchmark

Status: passed. Total records: 10,000; workers and organizations: 2; persistence mode: local; persistence root: system temporary directory; UUID mode: generated. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 5,000 | 218652 |
| 2 | 000000000000000000000002 | 5,000 | 218653 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are removed, while an explicitly configured persistence root is retained.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 10 | 10000 | 2433.98 | 4.1 | 4108.5 | 391.692 | 617.034 | 28.81 |
| create | 100 | 100 | 407.75 | 245.3 | 245.3 | 8.040 | 16.844 | 8.90 |
| readByUuid | 100 | 100 | 152.49 | 655.8 | 655.8 | 2.590 | 5.879 | 0.00 |
| indexedRead | 100 | 100 | 190.16 | 525.9 | 525.9 | 3.386 | 5.824 | 0.00 |
| update | 100 | 100 | 215.50 | 464.0 | 464.0 | 4.205 | 8.470 | 8.34 |
| delete | 100 | 100 | 356.33 | 280.6 | 280.6 | 7.040 | 11.649 | 13.28 |
| overall | 510 | 10500 | 3756.20 | 135.8 | 2795.4 | - | - | 59.33 |

Bulk create → in-memory indexes ready: 2.49 s. In-memory index catch-up after bulk acknowledgement: 0.03 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 14786. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 99.30%. Host memory average used: 64.48%; peak sampled used: 65.41%. Observed aggregate worker RSS peak: 413.8 MiB. Sum of per-worker peak RSS values: 404.6 MiB; individual peaks may not be simultaneous.

Disk mode note: real local persistence adapter attached. Correctness: {"uuidModeVerified":true,"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":true}.

## Capacity, recovery and operation outcomes

Configured request timeout: 0 ms; retry debounce: 3000 ms; observation limit: unlimited ms; no-progress watchdog: disabled ms; heartbeat timeout: 0 ms. Capacity is a retryable lifecycle signal. A timed-out create batch retains a stable operation ID and is checked on its worker before retrying.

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
| Active records/s (capacity-pressure wall time excluded) | 4108.5 |
| Effective records/s (including recovery and debounce) | 4108.5 |
| Effective records/s per assigned worker/core | 2054.2 |
| Aggregated active request records/s | 2553.2 |
| Time until all records acknowledged and indexed | 2487.0 ms |
| Time until persistence drained | not waited; index-ready is the default endpoint |
| Persistence completions/s during ingestion | 6666.4 |
| Persistence completions/s during capacity recovery | not sampled |
| Filesystem writes/s during ingestion | 147.7 |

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

Acknowledged-record throughput while workers are actively harvesting (the 75% of startup available-memory baseline): not sampled records/s. This is sampled separately from the retry/debounce lifecycle that begins at 80% admission pressure and resumes acceptance at or below 75%.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 10,006 | 0 | 0 | 9,636 | 4.79 |
| Index branch files | 6,396 | 1,232 | 0 | 5,148 | 12.52 |
| Configuration files (roots + catalogs) | 24 | 12 | 0 | 2 | 0.03 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 400 | 373 | 370 | 0.18 |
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
| Leaf document files | 10,206 | 200 | 0 | 7,840 | 4.89 |
| Index branch files | 16,970 | 11,722 | 0 | 4,268 | 55.45 |
| Configuration files (roots + catalogs) | 226 | 213 | 0 | 2 | 0.51 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 2,177 | 2,173 | 2,166 | 1.04 |
| Index branch files | 996 | 984 | 980 | 1.71 |
| Configuration files (roots + catalogs) | 11 | 11 | 11 | 0.01 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.


Create retries for memory-capacity responses: 0. The requester retries the same operation every 3,000 ms after each rejection, with no jitter or exponential increase. DB admission remains closed until telemetry reaches 75% or lower. Cumulative retry wait: 0 ms. Worker heartbeat and no-progress watchdogs only log warnings; the run continues until manually stopped or the workload completes.