> Initial paired run: baseline superseded/cancelled disposition counts were not collected correctly. Use repeat2 for these counters. Historical runtime pending-storage units differ; use diskRequestsAtIndexReady/AtEnd.outstandingRequests for comparable adapter queue sizes.

# Worker organization affinity benchmark

Status: passed. Total records: 100,000; workers and organizations: 2; disk mode: local. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 50,000 | 3737 |
| 2 | 000000000000000000000002 | 50,000 | 3738 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are then removed.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 100 | 100000 | 24687.87 | 4.1 | 4050.6 | 458.242 | 656.833 | 188.18 |
| create | 2000 | 2000 | 11485.04 | 174.1 | 174.1 | 11.472 | 16.153 | 90.04 |
| readByUuid | 2000 | 2000 | 2601.68 | 768.7 | 768.7 | 2.532 | 4.537 | 0.00 |
| indexedRead | 2000 | 2000 | 3890.11 | 514.1 | 514.1 | 3.853 | 6.006 | 0.00 |
| update | 2000 | 2000 | 3567.38 | 560.6 | 560.6 | 3.550 | 5.309 | 73.99 |
| delete | 2000 | 2000 | 11023.50 | 181.4 | 181.4 | 10.814 | 21.329 | 67.09 |
| overall | 10100 | 110000 | 57255.58 | 176.4 | 1921.2 | - | - | 419.30 |

Bulk create → in-memory indexes ready: 24.98 s. In-memory index catch-up after bulk acknowledgement: 0.19 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 150363. Index readiness waits only for the index queue; disk backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 99.63%. Host memory average used: 51.20%; peak sampled used: 69.26%. Observed aggregate worker RSS peak: 3020.2 MiB. Sum of per-worker peak RSS values: 3013.8 MiB; individual peaks may not be simultaneous.

Disk mode note: real local disk adapter attached. Correctness: {"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":true}.

## Storage accounting at in-memory index readiness

### Requests submitted to Disk, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 100,006 | 0 | 0 | 97,948 | 48.00 |
| Index branch files | 77,912 | 0 | 0 | 52,414 | 199.15 |
| Configuration files (roots + catalogs) | 114 | 0 | 0 | 1 | 0.25 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 2,077 | 2,059 | 2,058 | 0.98 |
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
| Leaf document files | 104,006 | 0 | 0 | 63,000 | 49.94 |
| Index branch files | 290,142 | 0 | 0 | 34,214 | 1611.75 |
| Configuration files (roots + catalogs) | 4,116 | 0 | 0 | 2 | 9.90 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 37,006 | 37,006 | 37,006 | 17.75 |
| Index branch files | 19,032 | 19,012 | 19,006 | 32.12 |
| Configuration files (roots + catalogs) | 12 | 12 | 12 | 0.01 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.
