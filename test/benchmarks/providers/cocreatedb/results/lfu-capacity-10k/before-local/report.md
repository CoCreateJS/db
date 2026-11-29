# Worker organization affinity benchmark

Status: passed. Total records: 10,000; workers and organizations: 2; persistence mode: local; UUID mode: generated. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 5,000 | 39797 |
| 2 | 000000000000000000000002 | 5,000 | 39798 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are then removed.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 10 | 10000 | 2369.07 | 4.2 | 4221.1 | 394.742 | 616.618 | 17.79 |
| create | 100 | 100 | 415.37 | 240.7 | 240.7 | 8.206 | 19.701 | 9.41 |
| readByUuid | 100 | 100 | 170.99 | 584.8 | 584.8 | 3.015 | 6.518 | 0.00 |
| indexedRead | 100 | 100 | 180.98 | 552.6 | 552.6 | 3.367 | 5.900 | 0.00 |
| update | 100 | 100 | 205.23 | 487.3 | 487.3 | 4.044 | 9.130 | 8.48 |
| delete | 100 | 100 | 330.52 | 302.6 | 302.6 | 6.451 | 9.949 | 10.30 |
| overall | 510 | 10500 | 3672.16 | 138.9 | 2859.4 | - | - | 45.98 |

Bulk create → in-memory indexes ready: 2.41 s. In-memory index catch-up after bulk acknowledgement: 0.02 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 14798. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 99.37%. Host memory average used: 22.68%; peak sampled used: 23.92%. Observed aggregate worker RSS peak: 399.0 MiB. Sum of per-worker peak RSS values: 398.5 MiB; individual peaks may not be simultaneous.

Disk mode note: real local persistence adapter attached. Correctness: {"uuidModeVerified":true,"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":true}.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 10,006 | 0 | 0 | 9,648 | 4.79 |
| Index branch files | 6,396 | 1,232 | 0 | 5,148 | 12.52 |
| Configuration files (roots + catalogs) | 24 | 12 | 0 | 2 | 0.03 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 379 | 371 | 358 | 0.18 |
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
| Leaf document files | 10,206 | 200 | 0 | 7,558 | 4.89 |
| Index branch files | 16,970 | 11,723 | 0 | 4,321 | 55.45 |
| Configuration files (roots + catalogs) | 226 | 213 | 0 | 2 | 0.51 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 2,460 | 2,454 | 2,448 | 1.17 |
| Index branch files | 941 | 928 | 926 | 1.62 |
| Configuration files (roots + catalogs) | 11 | 11 | 11 | 0.01 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.
