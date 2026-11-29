# Worker organization affinity benchmark

Status: passed. Total records: 600,000; workers and organizations: 2; persistence mode: local. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 300,000 | 18856 |
| 2 | 000000000000000000000002 | 300,000 | 18857 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are then removed.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 600 | 600000 | 269343.84 | 2.2 | 2227.6 | 867.255 | 1373.127 | 1807.43 |
| create | 20000 | 20000 | 1195460.61 | 16.7 | 16.7 | 106.760 | 855.393 | 1596.33 |
| readByUuid | 20000 | 20000 | 75553.57 | 264.7 | 264.7 | 6.526 | 5.755 | 0.00 |
| indexedRead | 20000 | 20000 | 84109.18 | 237.8 | 237.8 | 6.739 | 5.973 | 0.00 |
| update | 20000 | 20000 | 82204.57 | 243.3 | 243.3 | 6.316 | 6.421 | 1154.19 |
| delete | 20000 | 20000 | 231948.77 | 86.2 | 86.2 | 21.603 | 33.014 | 705.84 |
| overall | 100600 | 700000 | 1938620.54 | 51.9 | 361.1 | - | - | 5263.79 |

Bulk create → in-memory indexes ready: 273.18 s. In-memory index catch-up after bulk acknowledgement: 1.81 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 906421. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 95.49%. Host memory average used: 81.33%; peak sampled used: 89.26%. Observed aggregate worker RSS peak: 5778.1 MiB. Sum of per-worker peak RSS values: 6210.6 MiB; individual peaks may not be simultaneous.

Disk mode note: real local persistence adapter attached. Correctness: {"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":true}.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 600,006 | 0 | 0 | 591,836 | 288.50 |
| Index branch files | 529,832 | 211,499 | 0 | 314,583 | 1710.88 |
| Configuration files (roots + catalogs) | 614 | 600 | 0 | 2 | 1.46 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 8,186 | 8,171 | 8,170 | 3.91 |
| Index branch files | 3,761 | 3,754 | 3,750 | 6.37 |
| Configuration files (roots + catalogs) | 12 | 12 | 12 | 0.01 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.

## Storage accounting at workload end (before shutdown drain)

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 640,006 | 30,000 | 0 | 149,000 | 307.90 |
| Index branch files | 3,258,006 | 2,739,907 | 0 | 79,799 | 15824.08 |
| Configuration files (roots + catalogs) | 38,539 | 37,276 | 0 | 1 | 93.61 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 461,006 | 461,006 | 461,006 | 221.66 |
| Index branch files | 438,314 | 438,305 | 438,300 | 1393.56 |
| Configuration files (roots + catalogs) | 1,262 | 1,262 | 1,262 | 3.05 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.
