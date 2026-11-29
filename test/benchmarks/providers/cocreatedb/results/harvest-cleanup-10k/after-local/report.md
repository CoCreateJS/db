# Worker organization affinity benchmark

Status: passed. Total records: 10,000; workers and organizations: 2; persistence mode: local; persistence root: system temporary directory; UUID mode: generated. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 5,000 | 219699 |
| 2 | 000000000000000000000002 | 5,000 | 219700 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are removed, while an explicitly configured persistence root is retained.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 10 | 10000 | 2460.12 | 4.1 | 4064.8 | 414.908 | 623.867 | 8.93 |
| create | 100 | 100 | 425.91 | 234.8 | 234.8 | 8.491 | 19.042 | 11.16 |
| readByUuid | 100 | 100 | 151.51 | 660.0 | 660.0 | 2.855 | 4.976 | 0.00 |
| indexedRead | 100 | 100 | 179.01 | 558.6 | 558.6 | 3.412 | 5.866 | 0.00 |
| update | 100 | 100 | 207.49 | 481.9 | 481.9 | 4.047 | 8.437 | 18.15 |
| delete | 100 | 100 | 404.71 | 247.1 | 247.1 | 7.462 | 14.365 | 25.77 |
| overall | 510 | 10500 | 3828.77 | 133.2 | 2742.4 | - | - | 64.01 |

Bulk create → in-memory indexes ready: 2.50 s. In-memory index catch-up after bulk acknowledgement: 0.01 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 14937. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 99.29%. Host memory average used: 64.51%; peak sampled used: 65.88%. Observed aggregate worker RSS peak: 423.2 MiB. Sum of per-worker peak RSS values: 422.1 MiB; individual peaks may not be simultaneous.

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
| Active records/s (capacity-pressure wall time excluded) | 4064.8 |
| Effective records/s (including recovery and debounce) | 4064.8 |
| Effective records/s per assigned worker/core | 2032.4 |
| Aggregated active request records/s | 2410.4 |
| Time until all records acknowledged and indexed | 2501.4 ms |
| Time until persistence drained | not waited; index-ready is the default endpoint |
| Persistence completions/s during ingestion | 6604.7 |
| Persistence completions/s during capacity recovery | not sampled |
| Filesystem writes/s during ingestion | 81.2 |

The throughput timeline is retained in result.json. Set --wait-for-persistence-drain to measure full drain time; the default ends at index readiness and records the persistence backlog.

Acknowledged-record throughput while workers are actively harvesting (the 75% of startup available-memory baseline): not sampled records/s. This is sampled separately from the retry/debounce lifecycle that begins at 80% admission pressure and resumes acceptance at or below 75%.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 10,006 | 0 | 0 | 9,787 | 4.79 |
| Index branch files | 6,396 | 1,232 | 0 | 5,148 | 12.52 |
| Configuration files (roots + catalogs) | 24 | 12 | 0 | 2 | 0.03 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 244 | 220 | 219 | 0.10 |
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
| Leaf document files | 10,206 | 200 | 0 | 7,774 | 4.89 |
| Index branch files | 16,970 | 11,728 | 0 | 4,382 | 55.45 |
| Configuration files (roots + catalogs) | 226 | 214 | 0 | 1 | 0.51 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 2,240 | 2,235 | 2,232 | 1.07 |
| Index branch files | 871 | 864 | 860 | 1.50 |
| Configuration files (roots + catalogs) | 11 | 11 | 11 | 0.01 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.


Create retries for memory-capacity responses: 0. The requester retries the same operation every 3,000 ms after each rejection, with no jitter or exponential increase. DB admission remains closed until telemetry reaches 75% or lower. Cumulative retry wait: 0 ms. Worker heartbeat and no-progress watchdogs only log warnings; the run continues until manually stopped or the workload completes.