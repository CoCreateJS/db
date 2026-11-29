# Worker organization affinity benchmark

Status: passed. Total records: 600,000; workers and organizations: 2; persistence mode: local; UUID mode: generated. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 300,000 | 37788 |
| 2 | 000000000000000000000002 | 300,000 | 37789 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are then removed.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 600 | 600000 | 135635.83 | 4.4 | 4423.6 | 424.942 | 761.172 | 875.70 |
| create | 200 | 200 | 1034.30 | 193.4 | 193.4 | 10.153 | 18.290 | 844.71 |
| readByUuid | 200 | 200 | 234.99 | 851.1 | 851.1 | 2.122 | 4.913 | 0.00 |
| indexedRead | 200 | 200 | 319.37 | 626.2 | 626.2 | 3.125 | 4.954 | 0.00 |
| update | 200 | 200 | 352.63 | 567.2 | 567.2 | 3.306 | 5.856 | 812.33 |
| delete | 200 | 200 | 1129.41 | 177.1 | 177.1 | 10.723 | 19.252 | 968.21 |
| overall | 1600 | 601000 | 138706.54 | 11.5 | 4332.9 | - | - | 3500.94 |

Bulk create → in-memory indexes ready: 137.45 s. In-memory index catch-up after bulk acknowledgement: 0.88 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 903212. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 99.86%. Host memory average used: 62.47%; peak sampled used: 89.30%. Observed aggregate worker RSS peak: 5172.5 MiB. Sum of per-worker peak RSS values: 5192.2 MiB; individual peaks may not be simultaneous.

Disk mode note: real local persistence adapter attached. Correctness: {"uuidModeVerified":true,"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":true}.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 600,006 | 0 | 0 | 589,821 | 288.50 |
| Index branch files | 529,832 | 211,500 | 0 | 313,389 | 1710.88 |
| Configuration files (roots + catalogs) | 614 | 600 | 0 | 2 | 1.46 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 10,192 | 10,188 | 10,185 | 4.88 |
| Index branch files | 4,945 | 4,945 | 4,943 | 8.42 |
| Configuration files (roots + catalogs) | 12 | 12 | 12 | 0.01 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.

## Storage accounting at workload end (before shutdown drain)

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 600,406 | 400 | 0 | 585,295 | 288.70 |
| Index branch files | 558,112 | 239,694 | 0 | 311,161 | 1874.20 |
| Configuration files (roots + catalogs) | 1,016 | 1,002 | 0 | 2 | 2.43 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 14,734 | 14,718 | 14,711 | 7.05 |
| Index branch files | 7,257 | 7,257 | 7,257 | 12.33 |
| Configuration files (roots + catalogs) | 12 | 12 | 12 | 0.01 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.
