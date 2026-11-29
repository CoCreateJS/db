# Worker organization affinity benchmark

Status: passed. Total records: 400,000; workers and organizations: 4; disk mode: local. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 100,000 | 1816 |
| 2 | 000000000000000000000002 | 100,000 | 1817 |
| 3 | 000000000000000000000003 | 100,000 | 1820 |
| 4 | 000000000000000000000004 | 100,000 | 1824 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Shutdown drains remaining requests outside these workload timings.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 400 | 400000 | 46930.40 | 8.5 | 8523.3 | 442.103 | 583.359 | 5.54 |
| create | 40000 | 40000 | 137886.40 | 290.1 | 290.1 | 13.697 | 26.221 | 6.43 |
| readByUuid | 40000 | 40000 | 9987.04 | 4005.2 | 4005.2 | 0.987 | 3.646 | 0.00 |
| indexedRead | 40000 | 40000 | 14431.72 | 2771.7 | 2771.7 | 1.427 | 4.371 | 0.00 |
| update | 40000 | 40000 | 24824.63 | 1611.3 | 1611.3 | 2.459 | 6.416 | 0.90 |
| delete | 40000 | 40000 | 84370.38 | 474.1 | 474.1 | 8.420 | 16.026 | 2.44 |
| overall | 200400 | 600000 | 318430.58 | 629.3 | 1884.2 | - | - | 15.31 |

Bulk create → in-memory indexes ready: 46.95 s. In-memory index catch-up after bulk acknowledgement: 0.01 s. Pending index items at index-ready: 0. Outstanding storage requests at index-ready (not unique files): 595412. Index readiness waits only for the index queue; disk backlog remains an independent measurement.

Host CPU average across 4 available logical CPUs: 97.03%. Host memory average used: 74.44%; peak sampled used: 87.59%. Observed aggregate worker RSS peak: 10986.1 MiB. Sum of per-worker peak RSS values: 11016.5 MiB; individual peaks may not be simultaneous.

Disk mode note: real local disk adapter attached. Correctness: {"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":true}.

## Storage accounting at in-memory index readiness

### Requests submitted to Disk, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 400,012 | 0 | 0 | 388,077 | 192.05 |
| Index branch files | 324,892 | 112,864 | 0 | 207,331 | 903.63 |
| Configuration files (roots + catalogs) | 428 | 400 | 0 | 4 | 0.97 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 11,960 | 11,945 | 11,935 | 5.72 |
| Index branch files | 4,715 | 4,706 | 4,697 | 7.93 |
| Configuration files (roots + catalogs) | 24 | 24 | 24 | 0.02 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.

## Storage accounting at workload end (before shutdown drain)

### Requests submitted to Disk, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 480,012 | 62,655 | 0 | 0 | 230.85 |
| Index branch files | 5,971,480 | 5,718,475 | 0 | 0 | 27613.10 |
| Configuration files (roots + catalogs) | 80,432 | 80,286 | 0 | 0 | 195.38 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 417,357 | 417,357 | 417,357 | 200.47 |
| Index branch files | 253,005 | 253,005 | 253,005 | 495.25 |
| Configuration files (roots + catalogs) | 146 | 146 | 146 | 0.31 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.
