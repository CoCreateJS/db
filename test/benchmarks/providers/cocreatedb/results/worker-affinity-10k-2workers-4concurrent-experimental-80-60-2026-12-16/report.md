# Worker organization affinity benchmark

Status: passed. Total records: 10,000; workers and organizations: 2; persistence mode: local; persistence root: system temporary directory; UUID mode: generated. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 01a22f4b24927248847825cdabbfcb2e | 5,000 | 637675 |
| 2 | 01a22f4b249277ae9a7a675d0886b794 | 5,000 | 637676 |

## Throughput and acknowledgements

CRUD request loops use the configured per-worker concurrency and run concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are removed, while an explicitly configured persistence root is retained.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 10 | 10000 | 1786.11 | 5.6 | 5598.7 | 327.918 | 1141.641 | 3631.53 |
| create | 10000 | 10000 | 4287.24 | 2332.5 | 2332.5 | 1.643 | 2.644 | 1518.63 |
| readByUuid | 10000 | 10000 | 1781.74 | 5612.5 | 5612.5 | 0.693 | 1.313 | 0.00 |
| indexedRead | 10000 | 10000 | 255298.63 | 39.2 | 39.2 | 101.899 | 136.439 | 0.00 |
| update | 10000 | 10000 | 3605.40 | 2773.6 | 2773.6 | 1.311 | 2.614 | 449.41 |
| delete | 10000 | 10000 | 3540.10 | 2824.8 | 2824.8 | 1.316 | 1.719 | 2386.89 |
| overall | 50010 | 60000 | 270299.22 | 185.0 | 222.0 | - | - | 7986.45 |

Bulk create → in-memory indexes ready: 5.43 s. In-memory index catch-up after bulk acknowledgement: 3.63 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 0. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 99.92%. Host memory average used: 41.92%; peak sampled used: 42.83%. Observed aggregate worker RSS peak: 611.2 MiB. Sum of per-worker peak RSS values: 650.2 MiB; individual peaks may not be simultaneous.

Disk mode note: real local persistence adapter attached. Correctness: {"uuidModeVerified":true,"identityModeVerified":true,"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":true}.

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
| Active records/s (capacity-pressure wall time excluded) | 5598.7 |
| Effective records/s (including recovery and debounce) | 5598.7 |
| Effective records/s per assigned worker/core | 2799.4 |
| Aggregated active request records/s | 3050.0 |
| Time until all records acknowledged and indexed | 5426.3 ms |
| Time until persistence drained | not waited; index-ready is the default endpoint |
| Persistence completions/s during ingestion | 612.5 |
| Persistence completions/s during capacity recovery | not sampled |
| Filesystem writes/s during ingestion | 34.6 |

The throughput timeline is retained in result.json. Set --wait-for-persistence-drain to measure full drain time; the default ends at index readiness and records the persistence backlog.

Acknowledged-record throughput while workers are actively harvesting (the 80% of startup available-memory baseline): not sampled records/s. This run uses 2 concurrent requests per worker (4 total). Capacity admission is sampled separately from harvesting.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Organization seed definitions | 0 | 0 | 0 | 0 | 0.00 |
| Seed metadata files | 16 | 8 | 0 | 0 | 0.03 |
| Index root files | 192 | 136 | 0 | 0 | 3.09 |
| Index branch files | 6,000 | 996 | 0 | 0 | 9.33 |
| Leaf document files | 10,006 | 0 | 0 | 0 | 4.96 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Organization seed definitions | 0 | 0 | 0 | 0.00 |
| Seed metadata files | 0 | 0 | 0 | 0.00 |
| Index root files | 22 | 22 | 22 | 0.01 |
| Index branch files | 41 | 41 | 40 | 0.03 |
| Leaf document files | 6 | 6 | 6 | 0.00 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.

## Storage accounting at workload end (before shutdown drain)

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Organization seed definitions | 0 | 0 | 0 | 0 | 0.00 |
| Seed metadata files | 78 | 68 | 0 | 0 | 0.20 |
| Index root files | 826 | 728 | 0 | 0 | 30.51 |
| Index branch files | 16,807 | 5,204 | 0 | 0 | 25.05 |
| Leaf document files | 30,006 | 8,277 | 0 | 0 | 15.26 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Organization seed definitions | 0 | 0 | 0 | 0.00 |
| Seed metadata files | 0 | 0 | 0 | 0.00 |
| Index root files | 56 | 56 | 56 | 2.07 |
| Index branch files | 4,261 | 4,261 | 4,261 | 6.29 |
| Leaf document files | 3,787 | 3,786 | 3,786 | 1.88 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.


Create retries for memory-capacity responses: 0. The requester retries the same operation every 3,000 ms after each rejection, with no jitter or exponential increase. DB admission remains closed until telemetry reaches 75% or lower. Cumulative retry wait: 0 ms. Worker heartbeat and no-progress watchdogs only log warnings; the run continues until manually stopped or the workload completes.