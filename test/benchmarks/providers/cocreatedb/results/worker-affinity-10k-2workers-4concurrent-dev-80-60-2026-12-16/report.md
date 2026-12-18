# Worker organization affinity benchmark

Status: passed. Total records: 10,000; workers and organizations: 2; persistence mode: local; persistence root: system temporary directory; UUID mode: generated. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 01a22f4b24927248847825cdabbfcb2e | 5,000 | 638963 |
| 2 | 01a22f4b249277ae9a7a675d0886b794 | 5,000 | 638964 |

## Throughput and acknowledgements

CRUD request loops use the configured per-worker concurrency and run concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are removed, while an explicitly configured persistence root is retained.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 10 | 10000 | 1215.76 | 8.2 | 8225.3 | 218.915 | 647.251 | 2994.84 |
| create | 10000 | 10000 | 3758.21 | 2660.8 | 2660.8 | 1.450 | 2.835 | 2289.80 |
| readByUuid | 10000 | 10000 | 1796.54 | 5566.3 | 5566.3 | 0.695 | 1.161 | 0.00 |
| indexedRead | 10000 | 10000 | 144506.02 | 69.2 | 69.2 | 57.513 | 100.340 | 0.00 |
| update | 10000 | 10000 | 3706.27 | 2698.1 | 2698.1 | 1.414 | 2.860 | 725.51 |
| delete | 10000 | 10000 | 3424.41 | 2920.2 | 2920.2 | 1.223 | 1.613 | 1995.97 |
| overall | 50010 | 60000 | 158407.21 | 315.7 | 378.8 | - | - | 8006.12 |

Bulk create → in-memory indexes ready: 4.22 s. In-memory index catch-up after bulk acknowledgement: 2.99 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 0. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 99.93%. Host memory average used: 41.61%; peak sampled used: 42.88%. Observed aggregate worker RSS peak: 554.2 MiB. Sum of per-worker peak RSS values: 553.0 MiB; individual peaks may not be simultaneous.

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
| Active records/s (capacity-pressure wall time excluded) | 8225.3 |
| Effective records/s (including recovery and debounce) | 8225.3 |
| Effective records/s per assigned worker/core | 4112.6 |
| Aggregated active request records/s | 4568.7 |
| Time until all records acknowledged and indexed | 4220.9 ms |
| Time until persistence drained | not waited; index-ready is the default endpoint |
| Persistence completions/s during ingestion | 759.5 |
| Persistence completions/s during capacity recovery | not sampled |
| Filesystem writes/s during ingestion | 32.4 |

The throughput timeline is retained in result.json. Set --wait-for-persistence-drain to measure full drain time; the default ends at index readiness and records the persistence backlog.

Acknowledged-record throughput while workers are actively harvesting (the 80% of startup available-memory baseline): not sampled records/s. This run uses 2 concurrent requests per worker (4 total). Capacity admission is sampled separately from harvesting.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Organization roots files | 0 | 0 | 0 | 0 | 0.00 |
| Primary root files | 16 | 8 | 0 | 0 | 0.03 |
| Index branch files | 8,748 | 3,578 | 0 | 0 | 16.31 |
| Leaf document files | 10,006 | 0 | 0 | 0 | 4.96 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Organization roots files | 0 | 0 | 0 | 0.00 |
| Primary root files | 0 | 0 | 0 | 0.00 |
| Index branch files | 43 | 43 | 43 | 0.04 |
| Leaf document files | 6 | 6 | 6 | 0.00 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.

## Storage accounting at workload end (before shutdown drain)

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Organization roots files | 0 | 0 | 0 | 0 | 0.00 |
| Primary root files | 69 | 59 | 0 | 0 | 0.16 |
| Index branch files | 24,743 | 12,416 | 0 | 0 | 50.56 |
| Leaf document files | 30,006 | 7,510 | 0 | 0 | 15.26 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Organization roots files | 0 | 0 | 0 | 0.00 |
| Primary root files | 0 | 0 | 0 | 0.00 |
| Index branch files | 5,552 | 5,552 | 5,552 | 9.83 |
| Leaf document files | 4,596 | 4,596 | 4,596 | 2.29 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.


Create retries for memory-capacity responses: 0. The requester retries the same operation every 3,000 ms after each rejection, with no jitter or exponential increase. DB admission remains closed until telemetry reaches 75% or lower. Cumulative retry wait: 0 ms. Worker heartbeat and no-progress watchdogs only log warnings; the run continues until manually stopped or the workload completes.