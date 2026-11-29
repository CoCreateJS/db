# Worker organization affinity benchmark

Status: passed. Total records: 10,000; workers and organizations: 2; persistence mode: disabled; UUID mode: generated. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 5,000 | 48790 |
| 2 | 000000000000000000000002 | 5,000 | 48791 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are then removed.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 10 | 10000 | 2178.78 | 4.6 | 4589.7 | 344.673 | 546.645 | 6.18 |
| create | 100 | 100 | 87.58 | 1141.7 | 1141.7 | 1.645 | 3.054 | 0.99 |
| readByUuid | 100 | 100 | 40.02 | 2498.9 | 2498.9 | 0.724 | 1.889 | 0.00 |
| indexedRead | 100 | 100 | 79.22 | 1262.3 | 1262.3 | 1.562 | 3.951 | 0.00 |
| update | 100 | 100 | 90.09 | 1110.0 | 1110.0 | 1.681 | 4.601 | 0.56 |
| delete | 100 | 100 | 86.94 | 1150.2 | 1150.2 | 1.712 | 3.530 | 0.92 |
| overall | 510 | 10500 | 2562.63 | 199.0 | 4097.3 | - | - | 8.65 |

Bulk create → in-memory indexes ready: 2.21 s. In-memory index catch-up after bulk acknowledgement: 0.01 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 0. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 94.20%. Host memory average used: 21.37%; peak sampled used: 21.82%. Observed aggregate worker RSS peak: 288.2 MiB. Sum of per-worker peak RSS values: 288.3 MiB; individual peaks may not be simultaneous.

Disk mode note: persistence adapter disabled; in-memory-only run. Correctness: {"uuidModeVerified":true,"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":true}.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 0 | 0 | 0 | 0 | 0.00 |
| Index branch files | 0 | 0 | 0 | 0 | 0.00 |
| Configuration files (roots + catalogs) | 0 | 0 | 0 | 0 | 0.00 |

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
| Leaf document files | 0 | 0 | 0 | 0 | 0.00 |
| Index branch files | 0 | 0 | 0 | 0 | 0.00 |
| Configuration files (roots + catalogs) | 0 | 0 | 0 | 0 | 0.00 |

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


Create retries for memory-capacity responses: 0 (2,000 ms delay each; 0 ms cumulative retry delay across workers). Each retry sends a fresh worker request for the same batch after the prior failed request has been removed from the driver's pending RPC map.