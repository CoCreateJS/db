# Worker organization affinity benchmark

Status: passed. Total records: 800,000; workers and organizations: 4; disk mode: local. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 200,000 | 3636 |
| 2 | 000000000000000000000002 | 200,000 | 3637 |
| 3 | 000000000000000000000003 | 200,000 | 3638 |
| 4 | 000000000000000000000004 | 200,000 | 3644 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Shutdown drains remaining requests outside these workload timings.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 800 | 800000 | 98344.80 | 8.1 | 8134.6 | 460.237 | 593.453 | 5.65 |
| create | 40000 | 40000 | 500378.97 | 79.9 | 79.9 | 45.323 | 63.965 | 11.12 |
| readByUuid | 40000 | 40000 | 14681.36 | 2724.5 | 2724.5 | 1.425 | 5.323 | 0.00 |
| indexedRead | 40000 | 40000 | 24809.74 | 1612.3 | 1612.3 | 2.370 | 7.449 | 0.00 |
| update | 40000 | 40000 | 41379.25 | 966.7 | 966.7 | 3.655 | 9.155 | 6.48 |
| delete | 40000 | 40000 | 288421.58 | 138.7 | 138.7 | 15.948 | 29.619 | 1.33 |
| overall | 200800 | 1000000 | 968015.71 | 207.4 | 1033.0 | - | - | 24.58 |

Bulk create → in-memory indexes ready: 98.36 s. In-memory index catch-up after bulk acknowledgement: 0.01 s. Pending index items at index-ready: 0. Outstanding storage requests at index-ready (not unique files): 1176623. Index readiness waits only for the index queue; disk backlog remains an independent measurement.

Host CPU average across 4 available logical CPUs: 57.95%. Host memory average used: 81.05%; peak sampled used: 91.86%. Observed aggregate worker RSS peak: 12351.6 MiB. Sum of per-worker peak RSS values: 12962.4 MiB; individual peaks may not be simultaneous.

Disk mode note: real local disk adapter attached. Correctness: {"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":true}.

## Storage accounting at in-memory index readiness

### Requests submitted to Disk, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 800,012 | 0 | 0 | 767,984 | 384.53 |
| Index branch files | 688,448 | 264,178 | 0 | 408,635 | 2119.03 |
| Configuration files (roots + catalogs) | 828 | 800 | 0 | 4 | 1.94 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 32,049 | 32,035 | 32,028 | 15.35 |
| Index branch files | 15,645 | 15,638 | 15,635 | 26.42 |
| Configuration files (roots + catalogs) | 24 | 24 | 24 | 0.02 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.

## Storage accounting at workload end (before shutdown drain)

### Requests submitted to Disk, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 880,012 | 60,000 | 0 | 0 | 423.33 |
| Index branch files | 6,258,185 | 5,631,213 | 0 | 0 | 31856.33 |
| Configuration files (roots + catalogs) | 78,778 | 77,405 | 0 | 0 | 191.36 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 820,012 | 820,012 | 820,012 | 394.23 |
| Index branch files | 626,972 | 626,972 | 626,972 | 1733.39 |
| Configuration files (roots + catalogs) | 1,373 | 1,373 | 1,373 | 3.30 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.
