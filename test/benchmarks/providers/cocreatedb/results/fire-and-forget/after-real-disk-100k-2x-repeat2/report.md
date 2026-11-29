# Worker organization affinity benchmark

Status: passed. Total records: 100,000; workers and organizations: 2; disk mode: local. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 50,000 | 4311 |
| 2 | 000000000000000000000002 | 50,000 | 4312 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are then removed.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 100 | 100000 | 23872.77 | 4.2 | 4188.9 | 442.842 | 605.731 | 97.12 |
| create | 2000 | 2000 | 11485.80 | 174.1 | 174.1 | 11.473 | 15.866 | 91.08 |
| readByUuid | 2000 | 2000 | 2379.75 | 840.4 | 840.4 | 2.300 | 3.977 | 0.00 |
| indexedRead | 2000 | 2000 | 3695.37 | 541.2 | 541.2 | 3.664 | 5.117 | 0.00 |
| update | 2000 | 2000 | 3390.68 | 589.9 | 589.9 | 3.363 | 5.013 | 143.23 |
| delete | 2000 | 2000 | 10873.50 | 183.9 | 183.9 | 10.810 | 21.433 | 68.52 |
| overall | 10100 | 110000 | 55697.88 | 181.3 | 1974.9 | - | - | 399.95 |

Bulk create → in-memory indexes ready: 24.17 s. In-memory index catch-up after bulk acknowledgement: 0.10 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 150835. Index readiness waits only for the index queue; disk backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 99.80%. Host memory average used: 48.96%; peak sampled used: 66.31%. Observed aggregate worker RSS peak: 2741.7 MiB. Sum of per-worker peak RSS values: 2747.3 MiB; individual peaks may not be simultaneous.

Disk mode note: real local disk adapter attached. Correctness: {"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":true}.

## Storage accounting at in-memory index readiness

### Requests submitted to Disk, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 100,006 | 0 | 0 | 98,178 | 48.00 |
| Index branch files | 77,912 | 24,984 | 0 | 52,655 | 199.15 |
| Configuration files (roots + catalogs) | 114 | 102 | 0 | 2 | 0.25 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 1,843 | 1,837 | 1,828 | 0.88 |
| Index branch files | 282 | 273 | 273 | 0.47 |
| Configuration files (roots + catalogs) | 10 | 10 | 10 | 0.00 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.

## Storage accounting at workload end (before shutdown drain)

### Requests submitted to Disk, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 104,006 | 4,000 | 0 | 64,299 | 49.94 |
| Index branch files | 290,142 | 236,924 | 0 | 35,166 | 1611.75 |
| Configuration files (roots + catalogs) | 4,116 | 4,102 | 0 | 2 | 9.90 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 35,717 | 35,708 | 35,707 | 17.12 |
| Index branch files | 18,067 | 18,066 | 18,052 | 30.48 |
| Configuration files (roots + catalogs) | 12 | 12 | 12 | 0.01 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.
