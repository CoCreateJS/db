# Local DB CRUD request/response benchmark

Status: passed. Dataset: 4,000 records across 2 independent DB instances (2,000 records per organization). Operations: create, read, update, delete. Identity mode: DB-generated UUID and _id; fixture supplied neither.
Each process initialized its own standalone DB. There are no primary/worker roles and no IPC in the measured request path. Persistence: NFS via Disk adapter at instance 1: `/mnt/efs/db/CoCreateDB/benchmarks/request-response-nfs-4000-2x-2026-11-30-final/org-1`; instance 2: `/home/ubuntu/Dev/CoCreateJS/modules/db/efs/CoCreateDB/benchmarks/request-response-nfs-4000-2x-2026-11-30-final/org-2`.
Each individual local `db.send()` CRUD request was timed. Create fixture construction was outside its timing interval.

- Total acknowledged CRUD requests: 16,000
- Concurrent wall time through CRUD responses: 1378.52 ms
- Index drain after CRUD: 187.82 ms
- Disk drain after index completion: 390.96 ms
- Total elapsed through Disk.idle(): 1939.13 ms
- Measured request/response interval on the slower instance: 1255.98 ms
- Combined request/response throughput: 12739.09 acknowledged requests/s
- Wall run rate, including fixture and loop overhead: 11606.62 requests/s

## Lifecycle checkpoints

| Instance | CRUD time (ms) | Index backlog after CRUD | Persistence backlog after CRUD | Disk queue groups after CRUD | Index drain (ms) | Persistence backlog at index end | Disk queue groups at index end | Persistence backlog after drain | Disk queue groups after drain | Disk drain (ms) | Disk errors after drain |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 1142.98 | 2000 | 15 | 4 | 187.82 | 2014 | 5 | 0 | 0 | 371.84 | 0 |
| 2 | 1378.52 | 2000 | 15 | 4 | 152.43 | 2014 | 5 | 0 | 0 | 390.96 | 0 |

## Disk adapter I/O at index completion

### Instance 1

| File operation | Started | Completed | In flight | Successful | ENOENT | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 3.83 | 3.83 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 32.18 | 13.86 | 0 |
| write.config | 2 | 1 | 1 | 1 | 0 | 0 | 1323.06 | 1323.06 | 220 |
| write.branch | 11 | 1 | 10 | 1 | 0 | 0 | 1313.27 | 1313.27 | 367 |

### Instance 2

| File operation | Started | Completed | In flight | Successful | ENOENT | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 4.43 | 4.43 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 109.08 | 73.82 | 0 |
| write.config | 2 | 1 | 1 | 1 | 0 | 0 | 1526.95 | 1526.95 | 220 |
| write.branch | 11 | 1 | 10 | 1 | 0 | 0 | 1508.28 | 1508.28 | 367 |

## Disk adapter I/O after drain

### Instance 1

| File operation | Started | Completed | In flight | Successful | ENOENT | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 3.83 | 3.83 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 32.18 | 13.86 | 0 |
| write.config | 2 | 2 | 0 | 2 | 0 | 0 | 1409.84 | 1323.06 | 733 |
| write.branch | 11 | 11 | 0 | 11 | 0 | 0 | 15216.94 | 1401.81 | 3645 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 15.18 | 5.30 | 0 |
| delete.leaf | 2000 | 2000 | 0 | 2000 | 0 | 0 | 1918.60 | 6.52 | 0 |
| write.leaf | 3 | 3 | 0 | 3 | 0 | 0 | 130.33 | 46.30 | 345 |

### Instance 2

| File operation | Started | Completed | In flight | Successful | ENOENT | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 4.43 | 4.43 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 109.08 | 73.82 | 0 |
| write.config | 2 | 2 | 0 | 2 | 0 | 0 | 1674.36 | 1526.95 | 733 |
| write.branch | 11 | 11 | 0 | 11 | 0 | 0 | 17746.32 | 1686.76 | 3645 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 20.63 | 8.25 | 0 |
| delete.leaf | 2000 | 2000 | 0 | 2000 | 0 | 0 | 1400.76 | 3.90 | 0 |
| write.leaf | 3 | 3 | 0 | 3 | 0 | 0 | 207.70 | 79.31 | 345 |


DB-to-Disk adapter operation returns at the end of CRUD (mutation returns are admission acknowledgements, not physical writes):

### Instance 1

| Disk API operation | Calls | Returned | Failed | Return time (ms) | Max call (ms) |
|---|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 1 | 5.37 | 5.366 |
| write.config | 4 | 4 | 0 | 2.58 | 1.964 |
| read.branch | 4 | 4 | 4 | 32.91 | 13.946 |
| write.leaf | 3 | 3 | 0 | 0.62 | 0.325 |
| write.branch | 11 | 11 | 0 | 0.61 | 0.123 |

### Instance 2

| Disk API operation | Calls | Returned | Failed | Return time (ms) | Max call (ms) |
|---|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 1 | 5.84 | 5.844 |
| write.config | 4 | 4 | 0 | 0.80 | 0.446 |
| read.branch | 4 | 4 | 4 | 110.07 | 73.927 |
| write.leaf | 3 | 3 | 0 | 0.61 | 0.309 |
| write.branch | 11 | 11 | 0 | 0.48 | 0.084 |

## Per-instance combined throughput

| Instance | Organization | Requests | Elapsed (ms) | Throughput (ops/s) |
|---:|---|---:|---:|---:|
| 1 | 000000000000000000000001 | 8000 | 1142.98 | 6999.26 |
| 2 | 000000000000000000000002 | 8000 | 1378.52 | 5803.31 |

## Pooled operation results

| CRUD | Acknowledged | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min (ms) | Max (ms) | Request/response throughput (ops/s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 4000 | 0.256 | 0.140 | 0.281 | 2.239 | 0.098 | 140.790 | 6599.35 |
| read | 4000 | 0.069 | 0.044 | 0.083 | 0.660 | 0.020 | 6.222 | 26671.42 |
| update | 4000 | 0.157 | 0.092 | 0.188 | 2.230 | 0.052 | 7.461 | 11994.08 |
| delete | 4000 | 0.092 | 0.048 | 0.088 | 2.135 | 0.025 | 6.864 | 19944.14 |

Latency quantiles use a bounded uniform reservoir of at most 2048 samples per CRUD per instance; they are approximate. Counts, mean, min, and max are accumulated online. The collector retains no response objects and no full timing history.
CRUD wall throughput ends at the final CRUD response. Index draining is measured separately and completes before Disk draining begins. Disk adapter I/O comes from its optional onIO observer; Disk.idle() waits for adapter work, not a remote fsync or EFS durability confirmation.