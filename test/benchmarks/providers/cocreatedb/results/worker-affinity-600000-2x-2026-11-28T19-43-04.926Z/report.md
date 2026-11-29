# Worker organization affinity benchmark

Status: passed. Total records: 600,000; workers and organizations: 2; persistence mode: local. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 300,000 | 28148 |
| 2 | 000000000000000000000002 | 300,000 | 28149 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are then removed.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 600 | 600000 | 354647.14 | 1.7 | 1691.8 | 1145.386 | 3059.625 | 2801.42 |

Bulk create → in-memory indexes ready: 362.52 s. In-memory index catch-up after bulk acknowledgement: 2.80 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 906509. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 99.92%. Host memory average used: 68.12%; peak sampled used: 85.03%. Observed aggregate worker RSS peak: 4928.2 MiB. Sum of per-worker peak RSS values: 5002.9 MiB; individual peaks may not be simultaneous.

Disk mode note: real local persistence adapter attached. Correctness: {"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":"not run; workload ends at index-ready"}.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 600,006 | 0 | 0 | 591,792 | 288.50 |
| Index branch files | 529,832 | 211,500 | 0 | 314,715 | 1710.88 |
| Configuration files (roots + catalogs) | 614 | 600 | 0 | 2 | 1.46 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 8,225 | 8,221 | 8,214 | 3.94 |
| Index branch files | 3,628 | 3,623 | 3,617 | 6.16 |
| Configuration files (roots + catalogs) | 12 | 12 | 12 | 0.01 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.

## Storage accounting at workload end (before shutdown drain)

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 600,006 | 0 | 0 | 591,792 | 288.50 |
| Index branch files | 529,832 | 211,500 | 0 | 314,715 | 1710.88 |
| Configuration files (roots + catalogs) | 614 | 600 | 0 | 2 | 1.46 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 8,225 | 8,221 | 8,214 | 3.94 |
| Index branch files | 3,628 | 3,623 | 3,617 | 6.16 |
| Configuration files (roots + catalogs) | 12 | 12 | 12 | 0.01 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.
