# Worker organization affinity benchmark

Status: passed. Total records: 100,000; workers and organizations: 2; disk mode: local. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 50,000 | 4799 |
| 2 | 000000000000000000000002 | 50,000 | 4800 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are then removed.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 100 | 100000 | 24997.68 | 4.0 | 4000.4 | 464.782 | 659.195 | 100.21 |
| create | 2000 | 2000 | 11423.82 | 175.1 | 175.1 | 11.367 | 15.663 | 185.01 |
| readByUuid | 2000 | 2000 | 2228.64 | 897.4 | 897.4 | 2.219 | 3.936 | 0.00 |
| indexedRead | 2000 | 2000 | 3718.38 | 537.9 | 537.9 | 3.570 | 5.241 | 0.00 |
| update | 2000 | 2000 | 3318.08 | 602.8 | 602.8 | 3.262 | 4.663 | 78.12 |
| delete | 2000 | 2000 | 10070.90 | 198.6 | 198.6 | 10.042 | 16.678 | 86.92 |
| overall | 10100 | 110000 | 55757.50 | 181.1 | 1972.8 | - | - | 450.27 |

Bulk create → in-memory indexes ready: 25.22 s. In-memory index catch-up after bulk acknowledgement: 0.10 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 150867. Index readiness waits only for the index queue; disk backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 99.72%. Host memory average used: 49.36%; peak sampled used: 67.09%. Observed aggregate worker RSS peak: 2772.8 MiB. Sum of per-worker peak RSS values: 2783.6 MiB; individual peaks may not be simultaneous.

Disk mode note: real local disk adapter attached. Correctness: {"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":true}.

## Storage accounting at in-memory index readiness

### Requests submitted to Disk, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 100,006 | 0 | 0 | 98,060 | 48.00 |
| Index branch files | 77,912 | 24,984 | 0 | 52,805 | 199.15 |
| Configuration files (roots + catalogs) | 114 | 102 | 0 | 2 | 0.25 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 1,957 | 1,949 | 1,946 | 0.93 |
| Index branch files | 134 | 128 | 123 | 0.21 |
| Configuration files (roots + catalogs) | 10 | 10 | 10 | 0.00 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.

## Storage accounting at workload end (before shutdown drain)

### Requests submitted to Disk, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 104,006 | 4,000 | 0 | 64,484 | 49.94 |
| Index branch files | 290,142 | 236,924 | 0 | 35,009 | 1611.75 |
| Configuration files (roots + catalogs) | 4,116 | 4,102 | 0 | 2 | 9.90 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 35,535 | 35,522 | 35,522 | 17.04 |
| Index branch files | 18,224 | 18,209 | 18,209 | 30.73 |
| Configuration files (roots + catalogs) | 12 | 12 | 12 | 0.01 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.
