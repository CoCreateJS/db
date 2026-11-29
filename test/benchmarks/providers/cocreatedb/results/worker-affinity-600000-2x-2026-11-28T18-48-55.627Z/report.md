# Worker organization affinity benchmark

Status: passed. Total records: 600,000; workers and organizations: 2; persistence mode: noop. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 300,000 | 17275 |
| 2 | 000000000000000000000002 | 300,000 | 17276 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are then removed.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 600 | 600000 | 102393.47 | 5.9 | 5859.7 | 321.964 | 391.484 | 2.11 |
| create | 20000 | 20000 | 78971.54 | 253.3 | 253.3 | 7.843 | 10.741 | 0.56 |
| readByUuid | 20000 | 20000 | 3588.69 | 5573.1 | 5573.1 | 0.351 | 0.509 | 0.00 |
| indexedRead | 20000 | 20000 | 13325.79 | 1500.8 | 1500.8 | 1.315 | 2.020 | 0.00 |
| update | 20000 | 20000 | 10869.46 | 1840.0 | 1840.0 | 1.077 | 2.224 | 0.70 |
| delete | 20000 | 20000 | 60283.16 | 331.8 | 331.8 | 5.906 | 7.960 | 0.42 |
| overall | 100600 | 700000 | 269432.11 | 373.4 | 2598.1 | - | - | 3.81 |

Bulk create → in-memory indexes ready: 102.42 s. In-memory index catch-up after bulk acknowledgement: 0.00 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 0. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 98.85%. Host memory average used: 60.79%; peak sampled used: 71.92%. Observed aggregate worker RSS peak: 3655.8 MiB. Sum of per-worker peak RSS values: 3655.5 MiB; individual peaks may not be simultaneous.

Disk mode note: no-op adapter; no physical I/O. Correctness: {"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":true}.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 600,006 | 0 | 0 | 0 | 288.50 |
| Index branch files | 529,832 | 0 | 0 | 0 | 1710.88 |
| Configuration files (roots + catalogs) | 614 | 0 | 0 | 0 | 1.46 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 0 | 0 | 0 | 0.00 |
| Index branch files | 0 | 0 | 0 | 0.00 |
| Configuration files (roots + catalogs) | 0 | 0 | 0 | 0.00 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.

## Storage accounting at workload end (before shutdown drain)

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 640,006 | 0 | 0 | 0 | 307.90 |
| Index branch files | 3,370,540 | 0 | 0 | 0 | 16315.57 |
| Configuration files (roots + catalogs) | 40,616 | 0 | 0 | 0 | 98.66 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 0 | 0 | 0 | 0.00 |
| Index branch files | 0 | 0 | 0 | 0.00 |
| Configuration files (roots + catalogs) | 0 | 0 | 0 | 0.00 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.
