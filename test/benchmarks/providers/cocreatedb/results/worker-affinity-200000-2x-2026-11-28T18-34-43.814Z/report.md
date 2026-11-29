# Worker organization affinity benchmark

Status: passed. Total records: 200,000; workers and organizations: 2; persistence mode: local. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 100,000 | 14310 |
| 2 | 000000000000000000000002 | 100,000 | 14311 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are then removed.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 200 | 200000 | 50554.17 | 4.0 | 3956.2 | 475.420 | 662.247 | 442.31 |
| create | 20000 | 20000 | 176605.91 | 113.2 | 113.2 | 17.447 | 27.286 | 329.22 |
| readByUuid | 20000 | 20000 | 23731.58 | 842.8 | 842.8 | 2.293 | 4.952 | 0.00 |
| indexedRead | 20000 | 20000 | 32555.70 | 614.3 | 614.3 | 2.795 | 5.957 | 0.00 |
| update | 20000 | 20000 | 59788.45 | 334.5 | 334.5 | 5.963 | 8.873 | 0.95 |
| delete | 20000 | 20000 | 53665.67 | 372.7 | 372.7 | 5.249 | 16.156 | 4135.41 |
| overall | 100200 | 300000 | 396901.48 | 252.5 | 755.9 | - | - | 4907.89 |

Bulk create → in-memory indexes ready: 51.26 s. In-memory index catch-up after bulk acknowledgement: 0.44 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 301832. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 95.60%. Host memory average used: 60.57%; peak sampled used: 85.37%. Observed aggregate worker RSS peak: 5162.7 MiB. Sum of per-worker peak RSS values: 5228.0 MiB; individual peaks may not be simultaneous.

Disk mode note: real local persistence adapter attached. Correctness: {"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":true}.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 200,006 | 0 | 0 | 196,828 | 96.03 |
| Index branch files | 162,446 | 56,432 | 0 | 105,002 | 451.81 |
| Configuration files (roots + catalogs) | 214 | 200 | 0 | 2 | 0.49 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 3,205 | 3,182 | 3,178 | 1.52 |
| Index branch files | 1,012 | 1,012 | 1,012 | 1.71 |
| Configuration files (roots + catalogs) | 12 | 12 | 12 | 0.01 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.

## Storage accounting at workload end (before shutdown drain)

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 240,006 | 0 | 0 | 0 | 115.43 |
| Index branch files | 2,045,056 | 1,672,309 | 0 | 313 | 10364.17 |
| Configuration files (roots + catalogs) | 25,859 | 24,941 | 0 | 1 | 62.80 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 240,006 | 240,006 | 240,006 | 115.43 |
| Index branch files | 372,434 | 372,434 | 372,434 | 1231.99 |
| Configuration files (roots + catalogs) | 917 | 917 | 917 | 2.21 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.
