> Initial paired run: baseline superseded/cancelled disposition counts were not collected correctly. Use repeat2 for these counters. Historical runtime pending-storage units differ; use diskRequestsAtIndexReady/AtEnd.outstandingRequests for comparable adapter queue sizes.

# Worker organization affinity benchmark

Status: passed. Total records: 100,000; workers and organizations: 2; disk mode: local. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 50,000 | 3853 |
| 2 | 000000000000000000000002 | 50,000 | 3854 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are then removed.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 100 | 100000 | 24502.89 | 4.1 | 4081.2 | 452.623 | 662.970 | 185.93 |
| create | 2000 | 2000 | 11908.58 | 167.9 | 167.9 | 11.580 | 16.246 | 100.54 |
| readByUuid | 2000 | 2000 | 2270.77 | 880.8 | 880.8 | 2.245 | 3.808 | 0.00 |
| indexedRead | 2000 | 2000 | 3866.64 | 517.2 | 517.2 | 3.677 | 5.463 | 0.00 |
| update | 2000 | 2000 | 3396.71 | 588.8 | 588.8 | 3.352 | 4.942 | 82.24 |
| delete | 2000 | 2000 | 10708.96 | 186.8 | 186.8 | 10.592 | 19.479 | 71.08 |
| overall | 10100 | 110000 | 56654.54 | 178.3 | 1941.6 | - | - | 439.79 |

Bulk create → in-memory indexes ready: 24.79 s. In-memory index catch-up after bulk acknowledgement: 0.19 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 150099. Index readiness waits only for the index queue; disk backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 99.72%. Host memory average used: 48.51%; peak sampled used: 62.61%. Observed aggregate worker RSS peak: 2493.5 MiB. Sum of per-worker peak RSS values: 2490.5 MiB; individual peaks may not be simultaneous.

Disk mode note: real local disk adapter attached. Correctness: {"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":true}.

## Storage accounting at in-memory index readiness

### Requests submitted to Disk, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 100,006 | 0 | 0 | 97,684 | 48.00 |
| Index branch files | 77,912 | 24,984 | 0 | 52,414 | 199.15 |
| Configuration files (roots + catalogs) | 114 | 102 | 0 | 1 | 0.25 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 2,345 | 2,334 | 2,322 | 1.11 |
| Index branch files | 514 | 514 | 514 | 0.86 |
| Configuration files (roots + catalogs) | 11 | 11 | 11 | 0.01 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.

## Storage accounting at workload end (before shutdown drain)

### Requests submitted to Disk, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 104,006 | 4,000 | 0 | 61,368 | 49.94 |
| Index branch files | 290,142 | 236,922 | 0 | 33,784 | 1611.75 |
| Configuration files (roots + catalogs) | 4,116 | 4,102 | 0 | 2 | 9.90 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 38,657 | 38,643 | 38,638 | 18.53 |
| Index branch files | 19,436 | 19,436 | 19,436 | 32.82 |
| Configuration files (roots + catalogs) | 12 | 12 | 12 | 0.01 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.
