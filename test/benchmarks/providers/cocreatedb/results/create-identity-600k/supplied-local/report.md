# Worker organization affinity benchmark

Status: passed. Total records: 600,000; workers and organizations: 2; persistence mode: local; UUID mode: supplied. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 300,000 | 37122 |
| 2 | 000000000000000000000002 | 300,000 | 37123 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are then removed.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 600 | 600000 | 164275.24 | 3.7 | 3652.4 | 505.777 | 625.250 | 1064.01 |
| create | 200 | 200 | 1314.74 | 152.1 | 152.1 | 12.965 | 19.987 | 1010.08 |
| readByUuid | 200 | 200 | 230.41 | 868.0 | 868.0 | 2.170 | 3.775 | 0.00 |
| indexedRead | 200 | 200 | 312.12 | 640.8 | 640.8 | 3.010 | 4.686 | 0.00 |
| update | 200 | 200 | 434.17 | 460.7 | 460.7 | 3.854 | 7.369 | 868.27 |
| delete | 200 | 200 | 1062.46 | 188.2 | 188.2 | 10.478 | 15.679 | 941.22 |
| overall | 1600 | 601000 | 167629.13 | 9.5 | 3585.3 | - | - | 3883.58 |

Bulk create → in-memory indexes ready: 166.67 s. In-memory index catch-up after bulk acknowledgement: 1.06 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 905058. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 99.90%. Host memory average used: 65.19%; peak sampled used: 88.73%. Observed aggregate worker RSS peak: 5357.4 MiB. Sum of per-worker peak RSS values: 5377.4 MiB; individual peaks may not be simultaneous.

Disk mode note: real local persistence adapter attached. Correctness: {"uuidModeVerified":true,"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":true}.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 600,006 | 0 | 0 | 590,976 | 288.50 |
| Index branch files | 529,832 | 211,498 | 0 | 314,080 | 1710.88 |
| Configuration files (roots + catalogs) | 614 | 600 | 0 | 2 | 1.46 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 9,044 | 9,031 | 9,030 | 4.32 |
| Index branch files | 4,268 | 4,255 | 4,254 | 7.21 |
| Configuration files (roots + catalogs) | 12 | 12 | 12 | 0.01 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.

## Storage accounting at workload end (before shutdown drain)

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 600,406 | 400 | 0 | 586,000 | 288.70 |
| Index branch files | 558,112 | 239,694 | 0 | 311,592 | 1874.20 |
| Configuration files (roots + catalogs) | 1,016 | 1,002 | 0 | 2 | 2.43 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 14,006 | 14,006 | 14,006 | 6.71 |
| Index branch files | 6,856 | 6,836 | 6,826 | 11.59 |
| Configuration files (roots + catalogs) | 12 | 12 | 12 | 0.01 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.
