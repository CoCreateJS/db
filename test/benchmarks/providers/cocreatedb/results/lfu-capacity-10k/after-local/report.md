# Worker organization affinity benchmark

Status: passed. Total records: 10,000; workers and organizations: 2; persistence mode: local; UUID mode: generated. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 5,000 | 40510 |
| 2 | 000000000000000000000002 | 5,000 | 40511 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are then removed.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 10 | 10000 | 2400.93 | 4.2 | 4165.0 | 381.016 | 617.546 | 18.91 |
| create | 100 | 100 | 499.74 | 200.1 | 200.1 | 9.187 | 20.999 | 8.50 |
| readByUuid | 100 | 100 | 143.77 | 695.5 | 695.5 | 2.678 | 5.137 | 0.00 |
| indexedRead | 100 | 100 | 184.81 | 541.1 | 541.1 | 3.508 | 7.565 | 0.00 |
| update | 100 | 100 | 219.83 | 454.9 | 454.9 | 4.292 | 8.511 | 8.15 |
| delete | 100 | 100 | 338.56 | 295.4 | 295.4 | 6.541 | 10.604 | 23.39 |
| overall | 510 | 10500 | 3787.64 | 134.6 | 2772.2 | - | - | 58.95 |

Bulk create → in-memory indexes ready: 2.45 s. In-memory index catch-up after bulk acknowledgement: 0.02 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 14486. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 99.30%. Host memory average used: 23.08%; peak sampled used: 24.27%. Observed aggregate worker RSS peak: 411.3 MiB. Sum of per-worker peak RSS values: 410.4 MiB; individual peaks may not be simultaneous.

Disk mode note: real local persistence adapter attached. Correctness: {"uuidModeVerified":true,"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":true}.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 10,006 | 0 | 0 | 9,336 | 4.79 |
| Index branch files | 6,396 | 1,232 | 0 | 5,148 | 12.52 |
| Configuration files (roots + catalogs) | 24 | 12 | 0 | 2 | 0.03 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 693 | 670 | 670 | 0.32 |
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
| Leaf document files | 10,206 | 200 | 0 | 7,118 | 4.89 |
| Index branch files | 16,970 | 11,722 | 0 | 4,236 | 55.45 |
| Configuration files (roots + catalogs) | 226 | 212 | 0 | 2 | 0.51 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 2,917 | 2,899 | 2,888 | 1.39 |
| Index branch files | 1,012 | 1,012 | 1,012 | 1.75 |
| Configuration files (roots + catalogs) | 12 | 12 | 12 | 0.01 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.
