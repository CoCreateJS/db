# Worker organization affinity benchmark

Status: passed. Total records: 1,000; workers and organizations: 2; persistence mode: local; UUID mode: supplied. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 500 | 38864 |
| 2 | 000000000000000000000002 | 500 | 38865 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are then removed.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 2 | 1000 | 525.16 | 3.8 | 1904.2 | 218.182 | 239.074 | 4.94 |
| create | 20 | 20 | 76.22 | 262.4 | 262.4 | 7.399 | 9.326 | 3.24 |
| readByUuid | 20 | 20 | 31.90 | 627.0 | 627.0 | 2.997 | 4.595 | 0.00 |
| indexedRead | 20 | 20 | 39.49 | 506.4 | 506.4 | 3.830 | 6.808 | 0.00 |
| update | 20 | 20 | 40.41 | 494.9 | 494.9 | 3.929 | 5.703 | 3.04 |
| delete | 20 | 20 | 63.28 | 316.1 | 316.1 | 5.868 | 9.971 | 4.52 |
| overall | 102 | 1100 | 776.46 | 131.4 | 1416.7 | - | - | 15.74 |

Bulk create → in-memory indexes ready: 0.56 s. In-memory index catch-up after bulk acknowledgement: 0.00 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 1316. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 98.33%. Host memory average used: 19.71%; peak sampled used: 19.71%. Observed aggregate worker RSS peak: 159.0 MiB. Sum of per-worker peak RSS values: 159.4 MiB; individual peaks may not be simultaneous.

Disk mode note: real local persistence adapter attached. Correctness: {"uuidModeVerified":true,"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":true}.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 1,006 | 0 | 0 | 816 | 0.48 |
| Index branch files | 514 | 0 | 0 | 498 | 0.87 |
| Configuration files (roots + catalogs) | 16 | 4 | 0 | 2 | 0.01 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 221 | 200 | 190 | 0.09 |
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
| Leaf document files | 1,046 | 40 | 0 | 40 | 0.50 |
| Index branch files | 1,916 | 1,399 | 0 | 486 | 4.30 |
| Configuration files (roots + catalogs) | 58 | 46 | 0 | 2 | 0.11 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 982 | 969 | 966 | 0.46 |
| Index branch files | 47 | 42 | 31 | 0.05 |
| Configuration files (roots + catalogs) | 10 | 10 | 10 | 0.00 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.
