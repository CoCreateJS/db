# Worker organization affinity benchmark

Status: passed. Total records: 10,000; workers and organizations: 2; persistence mode: local; UUID mode: generated. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 5,000 | 48699 |
| 2 | 000000000000000000000002 | 5,000 | 48700 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are then removed.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 10 | 10000 | 2261.03 | 4.4 | 4422.8 | 370.049 | 547.437 | 28.93 |
| create | 100 | 100 | 427.25 | 234.1 | 234.1 | 7.998 | 17.908 | 19.35 |
| readByUuid | 100 | 100 | 145.40 | 687.8 | 687.8 | 2.853 | 5.081 | 0.00 |
| indexedRead | 100 | 100 | 168.36 | 594.0 | 594.0 | 3.069 | 5.096 | 0.00 |
| update | 100 | 100 | 196.95 | 507.7 | 507.7 | 3.850 | 8.512 | 8.19 |
| delete | 100 | 100 | 336.61 | 297.1 | 297.1 | 6.420 | 10.592 | 8.10 |
| overall | 510 | 10500 | 3535.59 | 144.2 | 2969.8 | - | - | 64.57 |

Bulk create → in-memory indexes ready: 2.31 s. In-memory index catch-up after bulk acknowledgement: 0.03 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 14688. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 99.09%. Host memory average used: 22.07%; peak sampled used: 23.25%. Observed aggregate worker RSS peak: 391.7 MiB. Sum of per-worker peak RSS values: 391.3 MiB; individual peaks may not be simultaneous.

Disk mode note: real local persistence adapter attached. Correctness: {"uuidModeVerified":true,"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":true}.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 10,006 | 0 | 0 | 9,538 | 4.79 |
| Index branch files | 6,396 | 1,232 | 0 | 5,148 | 12.52 |
| Configuration files (roots + catalogs) | 24 | 12 | 0 | 2 | 0.03 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 491 | 475 | 468 | 0.22 |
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
| Leaf document files | 10,206 | 200 | 0 | 7,512 | 4.89 |
| Index branch files | 16,970 | 11,722 | 0 | 4,236 | 55.45 |
| Configuration files (roots + catalogs) | 226 | 213 | 0 | 1 | 0.51 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 2,522 | 2,498 | 2,494 | 1.19 |
| Index branch files | 1,012 | 1,012 | 1,012 | 1.75 |
| Configuration files (roots + catalogs) | 12 | 12 | 12 | 0.01 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.


Create retries for memory-capacity responses: 0 (2,000 ms delay each; 0 ms cumulative retry delay across workers). Each retry sends a fresh worker request for the same batch after the prior failed request has been removed from the driver's pending RPC map.