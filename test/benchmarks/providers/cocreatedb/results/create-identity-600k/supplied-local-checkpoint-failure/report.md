# Worker organization affinity benchmark

Status: failed. Total records: 600,000; workers and organizations: 2; persistence mode: local; UUID mode: supplied. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 300,000 | 35559 |
| 2 | 000000000000000000000002 | 300,000 | 35560 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are then removed.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 600 | 600000 | 162766.15 | 3.7 | 3686.3 | 501.020 | 612.857 | 928.48 |

Bulk create → in-memory indexes ready: 165.17 s. In-memory index catch-up after bulk acknowledgement: 0.93 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 905097. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: not sampled%. Host memory average used: not sampled%; peak sampled used: not sampled%. Observed aggregate worker RSS peak: 5314.2 MiB. Sum of per-worker peak RSS values: 0.0 MiB; individual peaks may not be simultaneous.

Disk mode note: real local persistence adapter attached. Correctness: {"message":"ENOENT: no such file or directory, rename '/home/ubuntu/Dev/CoCreateJS/modules/db/test/benchmarks/providers/cocreatedb/results/create-identity-600k/supplied-local/phase-snapshots.json.tmp' -> '/home/ubuntu/Dev/CoCreateJS/modules/db/test/benchmarks/providers/cocreatedb/results/create-identity-600k/supplied-local/phase-snapshots.json'","stack":"Error: ENOENT: no such file or directory, rename '/home/ubuntu/Dev/CoCreateJS/modules/db/test/benchmarks/providers/cocreatedb/results/create-identity-600k/supplied-local/phase-snapshots.json.tmp' -> '/home/ubuntu/Dev/CoCreateJS/modules/db/test/benchmarks/providers/cocreatedb/results/create-identity-600k/supplied-local/phase-snapshots.json'\n    at async rename (node:internal/fs/promises:785:10)\n    at async writeCheckpoint (file:///home/ubuntu/Dev/CoCreateJS/modules/db/test/benchmarks/diagnostics/worker-affinity.mjs:279:5)\n    at async file:///home/ubuntu/Dev/CoCreateJS/modules/db/test/benchmarks/diagnostics/worker-affinity.mjs:376:5"}.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 600,006 | 0 | 0 | 591,000 | 288.50 |
| Index branch files | 529,832 | 211,499 | 0 | 314,095 | 1710.88 |
| Configuration files (roots + catalogs) | 614 | 600 | 0 | 2 | 1.46 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 9,006 | 9,006 | 9,006 | 4.31 |
| Index branch files | 4,267 | 4,246 | 4,238 | 7.27 |
| Configuration files (roots + catalogs) | 12 | 12 | 12 | 0.01 |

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
