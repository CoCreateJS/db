# Worker organization affinity benchmark

Status: passed. Total records: 100,000; workers and organizations: 2; disk mode: local. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 50,000 | 4217 |
| 2 | 000000000000000000000002 | 50,000 | 4218 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are then removed.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 100 | 100000 | 24832.26 | 4.0 | 4027.0 | 465.575 | 593.851 | 106.03 |
| create | 2000 | 2000 | 12026.76 | 166.3 | 166.3 | 11.949 | 16.945 | 95.46 |
| readByUuid | 2000 | 2000 | 2470.46 | 809.6 | 809.6 | 2.453 | 4.111 | 0.00 |
| indexedRead | 2000 | 2000 | 4269.75 | 468.4 | 468.4 | 4.223 | 6.666 | 0.00 |
| update | 2000 | 2000 | 3545.86 | 564.0 | 564.0 | 3.516 | 5.300 | 71.96 |
| delete | 2000 | 2000 | 10795.62 | 185.3 | 185.3 | 10.636 | 19.993 | 77.51 |
| overall | 10100 | 110000 | 57940.72 | 174.3 | 1898.5 | - | - | 350.96 |

Bulk create → in-memory indexes ready: 25.16 s. In-memory index catch-up after bulk acknowledgement: 0.11 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 150762. Index readiness waits only for the index queue; disk backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 99.54%. Host memory average used: 51.33%; peak sampled used: 64.25%. Observed aggregate worker RSS peak: 2586.6 MiB. Sum of per-worker peak RSS values: 2606.9 MiB; individual peaks may not be simultaneous.

Disk mode note: real local disk adapter attached. Correctness: {"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":true}.

## Storage accounting at in-memory index readiness

### Requests submitted to Disk, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 100,006 | 0 | 0 | 98,000 | 48.00 |
| Index branch files | 77,912 | 24,984 | 0 | 52,760 | 199.15 |
| Configuration files (roots + catalogs) | 114 | 102 | 0 | 2 | 0.25 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 2,006 | 2,006 | 2,006 | 0.96 |
| Index branch files | 197 | 171 | 168 | 0.29 |
| Configuration files (roots + catalogs) | 10 | 10 | 10 | 0.00 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.

## Storage accounting at workload end (before shutdown drain)

### Requests submitted to Disk, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 104,006 | 4,000 | 0 | 63,605 | 49.94 |
| Index branch files | 290,142 | 236,924 | 0 | 34,787 | 1611.75 |
| Configuration files (roots + catalogs) | 4,116 | 4,102 | 0 | 2 | 9.90 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 36,416 | 36,404 | 36,401 | 17.46 |
| Index branch files | 18,431 | 18,431 | 18,431 | 31.09 |
| Configuration files (roots + catalogs) | 12 | 12 | 12 | 0.01 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.
