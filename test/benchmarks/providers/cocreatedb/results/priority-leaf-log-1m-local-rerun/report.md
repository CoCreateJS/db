# Worker organization affinity benchmark

Status: passed. Total records: 1,000,000; workers and organizations: 2; persistence mode: local; persistence root: system temporary directory; UUID mode: supplied. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 500,000 | 275932 |
| 2 | 000000000000000000000002 | 500,000 | 275933 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are removed, while an explicitly configured persistence root is retained.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 1000 | 1000000 | 1153504.34 | 0.9 | 866.9 | 2279.013 | 3499.870 | 321.73 |
| create | 100 | 100 | 137.80 | 725.7 | 725.7 | 2.652 | 4.621 | 444.38 |
| readByUuid | 100 | 100 | 80.80 | 1237.7 | 1237.7 | 1.378 | 1.883 | 0.00 |
| indexedRead | 100 | 100 | 296.49 | 337.3 | 337.3 | 5.457 | 10.834 | 0.00 |
| update | 100 | 100 | 183.26 | 545.7 | 545.7 | 3.439 | 8.646 | 1.69 |
| delete | 100 | 100 | 124.40 | 803.8 | 803.8 | 2.100 | 4.020 | 327.06 |
| overall | 1500 | 1000500 | 1154327.08 | 1.3 | 866.7 | - | - | 1094.86 |

Bulk create → in-memory indexes ready: 1154.06 s. In-memory index catch-up after bulk acknowledgement: 0.32 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 1915. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 92.52%. Host memory average used: 84.78%; peak sampled used: 93.84%. Observed aggregate worker RSS peak: 2487.4 MiB. Sum of per-worker peak RSS values: 2655.4 MiB; individual peaks may not be simultaneous.

Disk mode note: real local persistence adapter attached. Correctness: {"uuidModeVerified":true,"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":true}.

## Capacity, recovery and operation outcomes

Configured request timeout: 0 ms; retry debounce: 3000 ms; observation limit: unlimited ms; no-progress watchdog: disabled ms; heartbeat timeout: 0 ms. Capacity is a retryable lifecycle signal. A timed-out create batch retains a stable operation ID and is checked on its worker before retrying.

| Outcome | Count |
| --- | ---: |
| Successful batches | 1000 |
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
| Acknowledged records | 1,000,000 / 1,000,000 |
| Active records/s (capacity-pressure wall time excluded) | 866.9 |
| Effective records/s (including recovery and debounce) | 866.9 |
| Effective records/s per assigned worker/core | 433.5 |
| Aggregated active request records/s | 438.8 |
| Time until all records acknowledged and indexed | 1154057.3 ms |
| Time until persistence drained | 1154839.4 |
| Persistence completions/s during ingestion | 5230.0 |
| Persistence completions/s during capacity recovery | not sampled |
| Filesystem writes/s during ingestion | 1633.5 |

The throughput timeline is retained in result.json. Set --wait-for-persistence-drain to measure full drain time; the default ends at index readiness and records the persistence backlog.

Acknowledged-record throughput while workers are actively harvesting (the 75% of startup available-memory baseline): 759.4 records/s. This is sampled separately from the retry/debounce lifecycle that begins at 85% admission pressure and resumes acceptance at or below 80%.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 1,000,006 | 0 | 0 | 1,000 | 480.98 |
| Index branch files | 908,864 | 22,940 | 0 | 915 | 3086.50 |
| Configuration files (roots + catalogs) | 8 | 4 | 0 | 0 | 0.00 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 999,006 | 999,006 | 999,006 | 480.50 |
| Index branch files | 884,082 | 884,066 | 884,066 | 2940.79 |
| Configuration files (roots + catalogs) | 947 | 947 | 947 | 2.27 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.

## Storage accounting at workload end (before shutdown drain)

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 1,000,206 | 98 | 0 | 0 | 481.08 |
| Index branch files | 910,925 | 23,308 | 0 | 0 | 3099.41 |
| Configuration files (roots + catalogs) | 8 | 4 | 0 | 0 | 0.00 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 1,000,108 | 1,000,108 | 1,000,108 | 481.03 |
| Index branch files | 886,664 | 886,664 | 886,664 | 2955.32 |
| Configuration files (roots + catalogs) | 957 | 957 | 957 | 2.30 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.


Create retries for memory-capacity responses: 0. The requester retries the same operation every 3,000 ms after each rejection, with no jitter or exponential increase. DB admission remains closed until telemetry reaches 80% or lower. Cumulative retry wait: 0 ms. Worker heartbeat and no-progress watchdogs only log warnings; the run continues until manually stopped or the workload completes.