# Worker organization affinity benchmark

Status: failed. Total records: 600,000; workers and organizations: 2; persistence mode: local; UUID mode: supplied. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 300,000 | 42552 |
| 2 | 000000000000000000000002 | 300,000 | 42553 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are then removed.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 600 | 600000 | 330366.35 | 1.8 | 1816.2 | 1056.228 | 910.557 | 321.30 |

Bulk create → in-memory indexes ready: 331.07 s. In-memory index catch-up after bulk acknowledgement: 0.32 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 360821. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 94.52%. Host memory average used: 66.19%; peak sampled used: 81.07%. Observed aggregate worker RSS peak: 4711.1 MiB. Sum of per-worker peak RSS values: 4729.6 MiB; individual peaks may not be simultaneous.

Disk mode note: real local persistence adapter attached. Correctness: {"uuidModeVerified":false,"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":"not run; workload ends at index-ready"}.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 600,006 | 0 | 0 | 235,453 | 288.50 |
| Index branch files | 529,832 | 211,409 | 0 | 125,366 | 1710.88 |
| Configuration files (roots + catalogs) | 614 | 598 | 0 | 2 | 1.46 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 364,576 | 364,561 | 364,553 | 175.21 |
| Index branch files | 193,057 | 193,057 | 193,057 | 326.80 |
| Configuration files (roots + catalogs) | 14 | 14 | 14 | 0.01 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.

## Storage accounting at workload end (before shutdown drain)

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 600,006 | 0 | 0 | 235,453 | 288.50 |
| Index branch files | 529,832 | 211,409 | 0 | 125,366 | 1710.88 |
| Configuration files (roots + catalogs) | 614 | 598 | 0 | 2 | 1.46 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 364,576 | 364,561 | 364,553 | 175.21 |
| Index branch files | 193,057 | 193,057 | 193,057 | 326.80 |
| Configuration files (roots + catalogs) | 14 | 14 | 14 | 0.01 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.


Create retries for memory-capacity responses: 143 (2,000 ms delay each; 286,000 ms cumulative retry delay across workers). Each retry sends a fresh worker request for the same batch after the prior failed request has been removed from the driver's pending RPC map.

## Index-ready reached; post-run validation failed

All 600,000 records were acknowledged and indexing reached zero pending items. The benchmark status is failed because the UUID-source fixture counter included rejected capacity attempts before acknowledgement, causing the post-run count check to fail. The fixture now counts UUID inputs only after successful DB acknowledgement; this run's index and persistence measurements remain available below and in the raw files. Latest checkpoint: failed during index-ready at 331.12 seconds. Acknowledged creates: 600,000 of 600,000; pending index entries: 0; pending persistence entries: 360,719. Host memory used: 71.30%; host CPU busy: 100.00%. Per-worker queue and memory details are in phase-snapshots.json.