# Worker organization affinity benchmark

Status: passed. Total records: 400,000; workers and organizations: 2; persistence mode: local. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 200,000 | 9093 |
| 2 | 000000000000000000000002 | 200,000 | 9094 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are then removed.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 400 | 400000 | 131692.17 | 3.0 | 3037.4 | 625.554 | 1054.898 | 1184.26 |
| create | 20000 | 20000 | 360430.32 | 55.5 | 55.5 | 35.740 | 32.964 | 989.57 |
| readByUuid | 20000 | 20000 | 43404.25 | 460.8 | 460.8 | 4.222 | 4.484 | 0.00 |
| indexedRead | 20000 | 20000 | 46003.84 | 434.7 | 434.7 | 4.581 | 5.124 | 0.00 |
| update | 20000 | 20000 | 55308.49 | 361.6 | 361.6 | 5.393 | 6.661 | 366.87 |
| delete | 20000 | 20000 | 165420.67 | 120.9 | 120.9 | 16.012 | 26.011 | 116.20 |
| overall | 100400 | 500000 | 802259.74 | 125.1 | 623.2 | - | - | 2656.90 |

Bulk create → in-memory indexes ready: 134.04 s. In-memory index catch-up after bulk acknowledgement: 1.18 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 604023. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 98.02%. Host memory average used: 72.32%; peak sampled used: 86.60%. Observed aggregate worker RSS peak: 5674.8 MiB. Sum of per-worker peak RSS values: 5808.8 MiB; individual peaks may not be simultaneous.

Disk mode note: real local persistence adapter attached. Correctness: {"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":true}.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 400,006 | 0 | 0 | 394,285 | 192.27 |
| Index branch files | 344,224 | 132,101 | 0 | 209,736 | 1059.51 |
| Configuration files (roots + catalogs) | 414 | 400 | 0 | 2 | 0.97 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 5,732 | 5,728 | 5,721 | 2.74 |
| Index branch files | 2,400 | 2,388 | 2,387 | 3.97 |
| Configuration files (roots + catalogs) | 12 | 12 | 12 | 0.01 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.

## Storage accounting at workload end (before shutdown drain)

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 440,006 | 40,000 | 0 | 62,161 | 211.67 |
| Index branch files | 3,184,914 | 2,971,857 | 0 | 34,774 | 16188.60 |
| Configuration files (roots + catalogs) | 40,416 | 40,400 | 0 | 2 | 98.18 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 337,851 | 337,846 | 337,845 | 162.35 |
| Index branch files | 178,297 | 178,286 | 178,283 | 302.43 |
| Configuration files (roots + catalogs) | 14 | 14 | 14 | 0.01 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.
