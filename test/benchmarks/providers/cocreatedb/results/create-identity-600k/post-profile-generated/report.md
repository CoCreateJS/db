# Worker organization affinity benchmark

Status: passed. Total records: 1,000; workers and organizations: 2; persistence mode: local; UUID mode: generated. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 500 | 38783 |
| 2 | 000000000000000000000002 | 500 | 38784 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are then removed.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 2 | 1000 | 388.06 | 5.2 | 2576.9 | 106.480 | 107.618 | 5.32 |
| create | 20 | 20 | 78.41 | 255.1 | 255.1 | 7.464 | 10.554 | 6.28 |
| readByUuid | 20 | 20 | 57.77 | 346.2 | 346.2 | 4.295 | 10.455 | 0.00 |
| indexedRead | 20 | 20 | 42.01 | 476.1 | 476.1 | 3.942 | 7.587 | 0.00 |
| update | 20 | 20 | 48.33 | 413.9 | 413.9 | 4.473 | 6.727 | 3.69 |
| delete | 20 | 20 | 58.93 | 339.4 | 339.4 | 5.277 | 7.360 | 2.17 |
| overall | 102 | 1100 | 673.50 | 151.4 | 1633.2 | - | - | 17.46 |

Bulk create → in-memory indexes ready: 0.43 s. In-memory index catch-up after bulk acknowledgement: 0.01 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 1444. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 99.38%. Host memory average used: 19.72%; peak sampled used: 19.72%. Observed aggregate worker RSS peak: 155.4 MiB. Sum of per-worker peak RSS values: 155.4 MiB; individual peaks may not be simultaneous.

Disk mode note: real local persistence adapter attached. Correctness: {"uuidModeVerified":true,"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":true}.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 1,006 | 0 | 0 | 944 | 0.48 |
| Index branch files | 514 | 0 | 0 | 498 | 0.87 |
| Configuration files (roots + catalogs) | 16 | 4 | 0 | 2 | 0.01 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 83 | 72 | 62 | 0.03 |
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
| Leaf document files | 1,046 | 40 | 0 | 175 | 0.50 |
| Index branch files | 1,916 | 1,400 | 0 | 500 | 4.30 |
| Configuration files (roots + catalogs) | 58 | 46 | 0 | 2 | 0.11 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 855 | 842 | 831 | 0.40 |
| Index branch files | 16 | 16 | 16 | 0.00 |
| Configuration files (roots + catalogs) | 10 | 10 | 10 | 0.00 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.
