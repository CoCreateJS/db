# Worker organization affinity benchmark

Status: passed. Total records: 600,000; workers and organizations: 2; persistence mode: local; UUID mode: supplied. The benchmark driver has no DB. Each worker process initializes a local DB instance and owns exactly one organization. Work is pinned to that worker for the entire run.

## Assignment

| Worker | Organization | Records | PID |
| --- | --- | ---: | ---: |
| 1 | 000000000000000000000001 | 300,000 | 55763 |
| 2 | 000000000000000000000002 | 300,000 | 55764 |

## Throughput and acknowledgements

CRUD request loops run sequentially within each worker and concurrently across workers. Throughput uses host-side IPC acknowledgement wall time. In-memory index catch-up is reported separately. A passed status covers workload correctness; storage can still be pending in the snapshots below. Worker processes stop after capturing results without waiting for storage completion; temporary fixtures are then removed.

| Operation | Requests | Records / operations | Ack wall (ms) | Requests/s | Records / operations/s | Avg ack (ms) | P95 ack (ms) | In-memory index catch-up (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| bulkCreate | 600 | 600000 | 187132.64 | 3.2 | 3206.3 | 550.465 | 673.459 | 896.67 |

Bulk create → in-memory indexes ready: 192.60 s. In-memory index catch-up after bulk acknowledgement: 0.90 s. Pending index items at index-ready: 0. Adapter-owned queued resource entries at index-ready: 857153. Index readiness waits only for the index queue; persistence backlog remains an independent measurement.

Host CPU average across 2 available logical CPUs: 93.84%. Host memory average used: 63.40%; peak sampled used: 84.09%. Observed aggregate worker RSS peak: 4883.8 MiB. Sum of per-worker peak RSS values: 5068.8 MiB; individual peaks may not be simultaneous.

Disk mode note: real local persistence adapter attached. Correctness: {"uuidModeVerified":true,"oneOrganizationPerWorker":true,"allWorkersUsed":true,"distinctWorkerProcesses":true,"allRecordsAcknowledged":true,"indexReadyOnAllWorkers":true,"crudSamplesPassed":"not run; workload ends at index-ready"}.

## Harvest and reload amplification at index readiness

| Metric | Value |
| --- | ---: |
| Trees harvested | 6 |
| Leaves harvested | 6 |
| Branches harvested | 16 |
| Tracked serialized payload bytes harvested | 4996 |
| Harvested leaves without a tracked payload size | 0 |
| Harvested branches without a tracked payload size | 0 |
| Reloaded harvested leaves | 0 |
| Reloaded harvested branches | 0 |
| Reloaded payload bytes | 0 |
| Leaf reload ratio | 0.00% |
| Branch reload ratio | 0.00% |
| Reloaded leaves subsequently rewritten | 0 |
| Reloaded branches subsequently rewritten | 0 |
| Rewritten serialized payload bytes | 0 |
| Correlated reload duration (ms) | 0.00 |
| Still awaiting reload | 6 leaves, 16 branches |
| Payload entries retained for correlation | 918324 |

Payload bytes are serialized persistence payload sizes, not heap bytes. Items without a size are listed explicitly. A reload is counted only when a successful leaf or branch hydration matches an item recorded as harvested. A rewrite is counted after such a reload when a corresponding persistence write is accepted or completed according to the adapter return contract; physical file I/O remains in filesystem counters. Reload duration includes adapter read, parsing and reconstruction; nested/concurrent timings can overlap, so their sum is not wall-clock time. Tracking retains per-payload UUID/size entries for correlation and therefore adds some benchmark memory overhead. The raw per-worker and per-primary values are in result.json and phase-snapshots.json.

## Storage accounting at in-memory index readiness

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 600,006 | 0 | 0 | 559,920 | 288.50 |
| Index branch files | 529,832 | 211,499 | 0 | 297,231 | 1710.88 |
| Configuration files (roots + catalogs) | 614 | 600 | 0 | 2 | 1.46 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 40,092 | 40,086 | 40,086 | 19.23 |
| Index branch files | 21,117 | 21,104 | 21,102 | 35.54 |
| Configuration files (roots + catalogs) | 12 | 12 | 12 | 0.01 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.

## Storage accounting at workload end (before shutdown drain)

### Requests submitted to Persistence, before coalescing

| Resource | Write requests submitted | Replaced while pending | Cancelled while pending | Write requests outstanding | Submitted payload (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Leaf document files | 600,006 | 0 | 0 | 559,920 | 288.50 |
| Index branch files | 529,832 | 211,499 | 0 | 297,231 | 1710.88 |
| Configuration files (roots + catalogs) | 614 | 600 | 0 | 2 | 1.46 |

### Filesystem writes after coalescing

| Resource | File writes started | File writes completed | Files published by rename | Completed file payload (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Leaf document files | 40,092 | 40,086 | 40,086 | 19.23 |
| Index branch files | 21,117 | 21,104 | 21,102 | 35.54 |
| Configuration files (roots + catalogs) | 12 | 12 | 12 | 0.01 |

These are filesystem API completions, not block-device/EBS IOPS or fsync durability.
Outstanding work is not counted as eliminated work. Replaced/cancelled counts come
from explicit adapter responses. In-memory branch mutation counts are not measured;
in-memory index readiness is reported separately from these storage tables.


Create retries for memory-capacity responses: 0 (2,000 ms delay each; 0 ms cumulative retry delay across workers). Each retry sends a fresh worker request for the same batch after the prior failed request has been removed from the driver's pending RPC map.