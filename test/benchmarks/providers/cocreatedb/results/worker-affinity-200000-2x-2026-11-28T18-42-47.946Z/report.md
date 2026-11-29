# Worker organization affinity benchmark

Status: passed. Total records: 200,000; workers and organizations: 2; persistence mode: noop. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 100,000 | 16006 |
| 2 | 000000000000000000000002 | 100,000 | 16007 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are then removed.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 200 | 200000 | 31461.05 | 6.4 | 6357.1 | 291.612 | 399.509 | 1.41 |
| create | 20000 | 20000 | 64541.84 | 309.9 | 309.9 | 6.428 | 8.615 | 0.75 |
| readByUuid | 20000 | 20000 | 3366.42 | 5941.0 | 5941.0 | 0.333 | 0.465 | 0.00 |
| indexedRead | 20000 | 20000 | 6521.91 | 3066.6 | 3066.6 | 0.644 | 0.975 | 0.00 |
| update | 20000 | 20000 | 11273.70 | 1774.0 | 1774.0 | 1.118 | 2.332 | 0.49 |
| delete | 20000 | 20000 | 47439.85 | 421.6 | 421.6 | 4.697 | 6.408 | 0.45 |
| overall | 100200 | 300000 | 164604.77 | 608.7 | 1822.5 | - | - | 3.10 |

Bulk create → in-memory indexes ready: 31.48 s. In-memory index catch-up after bulk acknowledgement: 0.00 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 0. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 98.84%. Host memory average used: 40.63%; peak sampled used: 47.78%. Observed aggregate worker RSS peak: 1858.8 MiB. Sum of per-worker peak RSS values: 1861.1 MiB; individual peaks may not be simultaneous.

Disk mode note: no-op adapter; no physical I/O. Correctness: {"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":true}.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 200,006 | 0 | 0 | 0 | 96.03 |
| Index branch files | 162,446 | 0 | 0 | 0 | 451.81 |
| Configuration files (roots + catalogs) | 214 | 0 | 0 | 0 | 0.49 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 0 | 0 | 0 | 0.00 |
| Index branch files | 0 | 0 | 0 | 0.00 |
| Configuration files (roots + catalogs) | 0 | 0 | 0 | 0.00 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.

## Storage accounting at workload end (before shutdown drain)

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 240,006 | 0 | 0 | 0 | 115.43 |
| Index branch files | 2,985,740 | 0 | 0 | 0 | 13806.55 |
| Configuration files (roots + catalogs) | 40,216 | 0 | 0 | 0 | 97.69 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 0 | 0 | 0 | 0.00 |
| Index branch files | 0 | 0 | 0 | 0.00 |
| Configuration files (roots + catalogs) | 0 | 0 | 0 | 0.00 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.
