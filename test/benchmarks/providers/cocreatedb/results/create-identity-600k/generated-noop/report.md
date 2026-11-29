# Worker organization affinity benchmark

Status: passed. Total records: 600,000; workers and organizations: 2; persistence mode: noop; UUID mode: generated. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 300,000 | 35147 |
| 2 | 000000000000000000000002 | 300,000 | 35148 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are then removed.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 600 | 600000 | 108025.60 | 5.6 | 5554.2 | 340.225 | 416.677 | 1.17 |
| create | 200 | 200 | 745.42 | 268.3 | 268.3 | 7.415 | 10.238 | 0.81 |
| readByUuid | 200 | 200 | 57.29 | 3490.8 | 3490.8 | 0.547 | 0.951 | 0.00 |
| indexedRead | 200 | 200 | 116.71 | 1713.7 | 1713.7 | 1.151 | 2.137 | 0.00 |
| update | 200 | 200 | 187.61 | 1066.0 | 1066.0 | 1.833 | 4.300 | 0.71 |
| delete | 200 | 200 | 757.14 | 264.2 | 264.2 | 7.461 | 11.081 | 0.62 |
| overall | 1600 | 601000 | 109889.77 | 14.6 | 5469.1 | - | - | 3.31 |

Bulk create → in-memory indexes ready: 108.03 s. In-memory index catch-up after bulk acknowledgement: 0.00 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 0. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 99.87%. Host memory average used: 47.06%; peak sampled used: 66.68%. Observed aggregate worker RSS peak: 3356.2 MiB. Sum of per-worker peak RSS values: 3356.2 MiB; individual peaks may not be simultaneous.

Disk mode note: no-op adapter; no physical I/O. Correctness: {"uuidModeVerified":true,"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":true}.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 600,006 | 0 | 0 | 0 | 288.50 |
| Index branch files | 529,832 | 0 | 0 | 0 | 1710.88 |
| Configuration files (roots + catalogs) | 614 | 0 | 0 | 0 | 1.46 |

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
| Leaf document files | 600,406 | 0 | 0 | 0 | 288.70 |
| Index branch files | 558,112 | 0 | 0 | 0 | 1874.20 |
| Configuration files (roots + catalogs) | 1,016 | 0 | 0 | 0 | 2.43 |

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
