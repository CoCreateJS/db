# Worker organization affinity benchmark

Status: passed. Total records: 10,000; workers and organizations: 2; persistence mode: local; persistence root: system temporary directory; UUID mode: generated. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 5,000 | 254409 |
| 2 | 000000000000000000000002 | 5,000 | 254410 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are removed, while an explicitly configured persistence root is retained.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 10 | 10000 | 2653.67 | 3.8 | 3768.4 | 433.418 | 595.390 | 19.87 |
| create | 100 | 100 | 408.88 | 244.6 | 244.6 | 8.118 | 14.282 | 14.14 |
| readByUuid | 100 | 100 | 167.12 | 598.4 | 598.4 | 3.202 | 5.633 | 0.00 |
| indexedRead | 100 | 100 | 211.15 | 473.6 | 473.6 | 4.070 | 6.243 | 0.00 |
| update | 100 | 100 | 216.27 | 462.4 | 462.4 | 3.964 | 9.577 | 8.20 |
| delete | 100 | 100 | 400.93 | 249.4 | 249.4 | 7.826 | 14.129 | 16.36 |
| overall | 510 | 10500 | 4058.01 | 125.7 | 2587.5 | - | - | 58.57 |

Bulk create → in-memory indexes ready: 2.76 s. In-memory index catch-up after bulk acknowledgement: 0.02 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 14881. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 99.12%. Host memory average used: 65.21%; peak sampled used: 66.58%. Observed aggregate worker RSS peak: 433.4 MiB. Sum of per-worker peak RSS values: 433.4 MiB; individual peaks may not be simultaneous.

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
| Active records/s (capacity-pressure wall time excluded) | 3768.4 |
| Effective records/s (including recovery and debounce) | 3768.4 |
| Effective records/s per assigned worker/core | 1884.2 |
| Aggregated active request records/s | 2307.5 |
| Time until all records acknowledged and indexed | 2763.7 ms |
| Time until persistence drained | not waited; index-ready is the default endpoint |
| Persistence completions/s during ingestion | 6023.5 |
| Persistence completions/s during capacity recovery | not sampled |
| Filesystem writes/s during ingestion | 77.4 |

The throughput timeline is retained in result.json. Set --wait-for-persistence-drain to measure full drain time; the default ends at index readiness and records the persistence backlog.

Acknowledged-record throughput while workers are actively harvesting (the 75% of startup available-memory baseline): not sampled records/s. This is sampled separately from the retry/debounce lifecycle that begins at 80% admission pressure and resumes acceptance at or below 75%.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 10,006 | 0 | 0 | 9,731 | 4.79 |
| Index branch files | 6,412 | 1,240 | 0 | 5,150 | 12.55 |
| Configuration files (roots + catalogs) | 8 | 4 | 0 | 0 | 0.00 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 307 | 275 | 275 | 0.13 |
| Index branch files | 22 | 22 | 22 | 0.01 |
| Configuration files (roots + catalogs) | 4 | 4 | 4 | 0.00 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.

## Storage accounting at workload end (before shutdown drain)

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 10,206 | 200 | 0 | 7,710 | 4.89 |
| Index branch files | 17,188 | 11,931 | 0 | 4,312 | 55.96 |
| Configuration files (roots + catalogs) | 8 | 4 | 0 | 0 | 0.00 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 2,311 | 2,299 | 2,296 | 1.10 |
| Index branch files | 953 | 946 | 945 | 1.64 |
| Configuration files (roots + catalogs) | 4 | 4 | 4 | 0.00 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.


Create retries for memory-capacity responses: 0. The requester retries the same operation every 3,000 ms after each rejection, with no jitter or exponential increase. DB admission remains closed until telemetry reaches 75% or lower. Cumulative retry wait: 0 ms. Worker heartbeat and no-progress watchdogs only log warnings; the run continues until manually stopped or the workload completes.