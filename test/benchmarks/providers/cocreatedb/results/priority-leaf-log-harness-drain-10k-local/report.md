# Worker organization affinity benchmark

Status: passed. Total records: 10,000; workers and organizations: 2; persistence mode: local; persistence root: system temporary directory; UUID mode: supplied. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 5,000 | 275011 |
| 2 | 000000000000000000000002 | 5,000 | 275012 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are removed, while an explicitly configured persistence root is retained.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 10 | 10000 | 9128.89 | 1.1 | 1095.4 | 1756.592 | 1945.490 | 5.78 |
| create | 100 | 100 | 835.78 | 119.6 | 119.6 | 16.005 | 28.050 | 7.14 |
| readByUuid | 100 | 100 | 56.80 | 1760.6 | 1760.6 | 0.900 | 3.532 | 0.00 |
| indexedRead | 100 | 100 | 57.86 | 1728.2 | 1728.2 | 1.124 | 2.223 | 0.00 |
| update | 100 | 100 | 157.49 | 635.0 | 635.0 | 2.914 | 10.570 | 0.68 |
| delete | 100 | 100 | 348.38 | 287.0 | 287.0 | 6.805 | 12.170 | 8.87 |
| overall | 510 | 10500 | 10585.19 | 48.2 | 992.0 | - | - | 22.47 |

Bulk create → in-memory indexes ready: 9.15 s. In-memory index catch-up after bulk acknowledgement: 0.01 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 3348. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 98.93%. Host memory average used: 65.28%; peak sampled used: 66.86%. Observed aggregate worker RSS peak: 442.8 MiB. Sum of per-worker peak RSS values: 442.8 MiB; individual peaks may not be simultaneous.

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
| Active records/s (capacity-pressure wall time excluded) | 1095.4 |
| Effective records/s (including recovery and debounce) | 1095.4 |
| Effective records/s per assigned worker/core | 547.7 |
| Aggregated active request records/s | 569.3 |
| Time until all records acknowledged and indexed | 9149.9 ms |
| Time until persistence drained | 9802.0 |
| Persistence completions/s during ingestion | 6164.1 |
| Persistence completions/s during capacity recovery | not sampled |
| Filesystem writes/s during ingestion | 1422.9 |

The throughput timeline is retained in result.json. Set --wait-for-persistence-drain to measure full drain time; the default ends at index readiness and records the persistence backlog.

Acknowledged-record throughput while workers are actively harvesting (the 75% of startup available-memory baseline): not sampled records/s. This is sampled separately from the retry/debounce lifecycle that begins at 85% admission pressure and resumes acceptance at or below 80%.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 10,006 | 0 | 0 | 2,000 | 4.79 |
| Index branch files | 6,412 | 0 | 0 | 1,348 | 12.55 |
| Configuration files (roots + catalogs) | 8 | 4 | 0 | 0 | 0.00 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 8,006 | 8,006 | 8,006 | 3.83 |
| Index branch files | 5,073 | 5,053 | 5,050 | 9.74 |
| Configuration files (roots + catalogs) | 18 | 18 | 18 | 0.02 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.

## Storage accounting at workload end (before shutdown drain)

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 10,206 | 29 | 0 | 0 | 4.89 |
| Index branch files | 17,188 | 7,890 | 0 | 0 | 55.96 |
| Configuration files (roots + catalogs) | 8 | 4 | 0 | 0 | 0.00 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 10,177 | 10,177 | 10,177 | 4.87 |
| Index branch files | 9,251 | 9,251 | 9,251 | 23.66 |
| Configuration files (roots + catalogs) | 51 | 51 | 51 | 0.10 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.


Create retries for memory-capacity responses: 0. The requester retries the same operation every 3,000 ms after each rejection, with no jitter or exponential increase. DB admission remains closed until telemetry reaches 80% or lower. Cumulative retry wait: 0 ms. Worker heartbeat and no-progress watchdogs only log warnings; the run continues until manually stopped or the workload completes.