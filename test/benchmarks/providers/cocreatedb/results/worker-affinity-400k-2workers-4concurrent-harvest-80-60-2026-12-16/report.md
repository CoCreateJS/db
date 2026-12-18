# Worker organization affinity benchmark

Status: stopped. Total records: 400,000; workers and organizations: 2; persistence mode: local; persistence root: system temporary directory; UUID mode: generated. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 01a22f4b24927248847825cdabbfcb2e | 200,000 | 628031 |
| 2 | 01a22f4b249277ae9a7a675d0886b794 | 200,000 | 628032 |

## Throughput and acknowledgements

CRUD request loops use the configured per-worker concurrency and run concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are removed, while an explicitly configured persistence root is retained.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 400 | 400000 | 25742.48 | 15.5 | 15538.5 | 111.917 | 535.374 | 231953.84 |
| create | 20000 | 20000 | 21117.00 | 947.1 | 947.1 | 3.740 | 4.527 | 4863.22 |
| readByUuid | 20000 | 20000 | 4148.55 | 4821.0 | 4821.0 | 0.805 | 1.710 | 0.00 |

Bulk create → in-memory indexes ready: 257.77 s. In-memory index catch-up after bulk acknowledgement: 231.95 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 0. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: not sampled%. Host memory average used: not sampled%; peak sampled used: not sampled%. Observed aggregate worker RSS peak: 3564.0 MiB. Sum of per-worker peak RSS values: 0.0 MiB; individual peaks may not be simultaneous.

Disk mode note: real local persistence adapter attached. Correctness: undefined.

## Capacity, recovery and operation outcomes

Configured request timeout: 0 ms; retry debounce: 3000 ms; observation limit: unlimited ms; no-progress watchdog: disabled ms; heartbeat timeout: 0 ms. Capacity is a retryable lifecycle signal. A timed-out create batch retains a stable operation ID and is checked on its worker before retrying.

| Outcome | Count |
| --- | ---: |
| Successful batches | 400 |
| Capacity signals | 0 |
| Retry attempts | 0 |
| Successful recoveries | 0 |
| Timed-out requests with verified outcomes | 0 |
| Timed-out mutations with unknown outcome | 0 |
| Unresponsive workers | 0 |
| Unexpected worker exits | 2 |
| Unrecoverable operational failures | 0 |
| Total debounce time (worker-ms) | 0.0 |
| Total capacity pressure (worker-ms) | 0.0 |
| Overlapping pressure time (wall-ms) | 0.0 |

Per-worker recovery episodes, termination details, resource samples, queue progress and failure stacks are recorded in result.json and phase-snapshots.json. Worker liveness, successful DB acknowledgements and persistence completions have separate timestamps. Benchmark status is **stopped**.

## Throughput and persistence progress

| Metric | Value |
| --- | ---: |
| Acknowledged records | 400,000 / 400,000 |
| Active records/s (capacity-pressure wall time excluded) | 15538.5 |
| Effective records/s (including recovery and debounce) | 15538.5 |
| Effective records/s per assigned worker/core | 7769.3 |
| Aggregated active request records/s | 8936.5 |
| Time until all records acknowledged and indexed | 257770.0 ms |
| Time until persistence drained | not waited; index-ready is the default endpoint |
| Persistence completions/s during ingestion | 1424.6 |
| Persistence completions/s during capacity recovery | not sampled |
| Filesystem writes/s during ingestion | 3.1 |

The throughput timeline is retained in result.json. Set --wait-for-persistence-drain to measure full drain time; the default ends at index readiness and records the persistence backlog.

Acknowledged-record throughput while workers are actively harvesting (the 80% of startup available-memory baseline): not sampled records/s. This run uses 2 concurrent requests per worker (4 total). Capacity admission is sampled separately from harvesting.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Organization seed definitions | 0 | 0 | 0 | 0 | 0.00 |
| Seed metadata files | 398 | 390 | 0 | 0 | 1.05 |
| Index root files | 8,186 | 8,062 | 0 | 0 | 3772.74 |
| Index branch files | 271,068 | 65,172 | 0 | 0 | 424.93 |
| Leaf document files | 400,006 | 0 | 0 | 0 | 199.13 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Organization seed definitions | 0 | 0 | 0 | 0.00 |
| Seed metadata files | 0 | 0 | 0 | 0.00 |
| Index root files | 22 | 22 | 22 | 0.01 |
| Index branch files | 416 | 416 | 415 | 0.56 |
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
| Seed metadata files | 0 | 0 | 0 | 0 | 0.00 |
| Index root files | 0 | 0 | 0 | 0 | 0.00 |
| Index branch files | 0 | 0 | 0 | 0 | 0.00 |
| Leaf document files | 0 | 0 | 0 | 0 | 0.00 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Organization seed definitions | 0 | 0 | 0 | 0.00 |
| Seed metadata files | 0 | 0 | 0 | 0.00 |
| Index root files | 0 | 0 | 0 | 0.00 |
| Index branch files | 0 | 0 | 0 | 0.00 |
| Leaf document files | 0 | 0 | 0 | 0.00 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.


Create retries for memory-capacity responses: 0. The requester retries the same operation every 3,000 ms after each rejection, with no jitter or exponential increase. DB admission remains closed until telemetry reaches 75% or lower. Cumulative retry wait: 0 ms. Worker heartbeat and no-progress watchdogs only log warnings; the run continues until manually stopped or the workload completes.

## Latest saved index-ready validation failure

Index-ready was reached, but post-run validation failed. Latest checkpoint: periodic during index-ready at 750.39 seconds. Acknowledged creates: 400,000 of 400,000; pending index entries: 0; pending persistence entries: 0. Host memory used: 70.60%; host CPU busy: 100.00%. Per-worker queue and memory details are in phase-snapshots.json.