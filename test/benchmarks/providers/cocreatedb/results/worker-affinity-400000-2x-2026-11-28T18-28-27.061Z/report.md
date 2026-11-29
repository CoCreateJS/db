# Worker organization affinity benchmark

Status: passed. Total records: 400,000; workers and organizations: 2; persistence mode: noop. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 200,000 | 13006 |
| 2 | 000000000000000000000002 | 200,000 | 13007 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are then removed.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 400 | 400000 | 66471.09 | 6.0 | 6017.7 | 310.145 | 392.715 | 1.46 |
| create | 20000 | 20000 | 72566.40 | 275.6 | 275.6 | 7.191 | 9.980 | 0.51 |
| readByUuid | 20000 | 20000 | 3705.50 | 5397.4 | 5397.4 | 0.363 | 0.562 | 0.00 |
| indexedRead | 20000 | 20000 | 8680.46 | 2304.0 | 2304.0 | 0.826 | 1.812 | 0.00 |
| update | 20000 | 20000 | 13219.64 | 1512.9 | 1512.9 | 1.288 | 3.003 | 0.44 |
| delete | 20000 | 20000 | 61459.58 | 325.4 | 325.4 | 6.052 | 8.143 | 0.43 |
| overall | 100400 | 500000 | 226102.65 | 444.0 | 2211.4 | - | - | 2.85 |

Bulk create → in-memory indexes ready: 66.48 s. In-memory index catch-up after bulk acknowledgement: 0.00 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 0. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 98.25%. Host memory average used: 49.95%; peak sampled used: 57.20%. Observed aggregate worker RSS peak: 2665.2 MiB. Sum of per-worker peak RSS values: 2735.0 MiB; individual peaks may not be simultaneous.

Disk mode note: no-op adapter; no physical I/O. Correctness: {"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":true}.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 400,006 | 0 | 0 | 0 | 192.27 |
| Index branch files | 344,224 | 0 | 0 | 0 | 1059.51 |
| Configuration files (roots + catalogs) | 414 | 0 | 0 | 0 | 0.97 |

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
| Leaf document files | 440,006 | 0 | 0 | 0 | 211.67 |
| Index branch files | 3,184,914 | 0 | 0 | 0 | 16188.60 |
| Configuration files (roots + catalogs) | 40,416 | 0 | 0 | 0 | 98.18 |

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
