# Local DB CRUD request/response benchmark

Status: passed. Dataset: 4,000 records across 2 independent DB instances (2,000 records per organization). Operations: create, read, update, delete. Identity mode: DB-generated UUID and _id; fixture supplied neither.
Each process initialized its own standalone DB. There are no primary/worker roles and no IPC in the measured request path. Persistence: NFS via Disk adapter at instance 1: `/mnt/efs/db/CoCreateDB/benchmarks/request-response-nfs-4000-2x-2026-11-30-rerun/org-1`; instance 2: `/home/ubuntu/Dev/CoCreateJS/modules/db/efs/CoCreateDB/benchmarks/request-response-nfs-4000-2x-2026-11-30-rerun/org-2`.
Each individual local `db.send()` CRUD request was timed. Create fixture construction was outside its timing interval.

- Total acknowledged CRUD requests: 16,000
- Concurrent wall time through CRUD responses: 1192.70 ms
- Index drain after CRUD: 209.91 ms
- Disk drain after index completion: 1101.40 ms
- Total elapsed through Disk.idle(): 2511.44 ms
- Measured request/response interval on the slower instance: 1097.70 ms
- Combined request/response throughput: 14575.90 acknowledged requests/s
- Wall run rate, including fixture and loop overhead: 13414.98 requests/s

## Lifecycle checkpoints

| Instance | CRUD time (ms) | Index backlog after CRUD | Index drain (ms) | Persistence backlog at index end | Disk queue groups at index end | Disk drain (ms) | Disk errors after drain |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 1192.70 | 2000 | 178.70 | 2015 | 5 | 1082.07 | 0 |
| 2 | 1184.74 | 2000 | 209.91 | 2015 | 5 | 1101.40 | 0 |

## Disk adapter I/O at index completion

### Instance 1

| File operation | Calls | Successful | ENOENT | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 0 | 1 | 0 | 4.04 | 4.04 | 0 |
| read.branch | 4 | 0 | 4 | 0 | 23.76 | 8.85 | 0 |

### Instance 2

| File operation | Calls | Successful | ENOENT | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 0 | 1 | 0 | 7.79 | 7.79 | 0 |
| read.branch | 4 | 0 | 4 | 0 | 44.22 | 30.28 | 0 |

## Disk adapter I/O after drain

### Instance 1

| File operation | Calls | Successful | ENOENT | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 0 | 1 | 0 | 4.04 | 4.04 | 0 |
| read.branch | 4 | 0 | 4 | 0 | 23.76 | 8.85 | 0 |
| write.config | 2 | 2 | 0 | 0 | 1479.86 | 1434.74 | 733 |
| write.branch | 11 | 11 | 0 | 0 | 15973.69 | 1466.05 | 3645 |
| read.file | 4 | 0 | 4 | 0 | 9.08 | 2.94 | 0 |
| delete.leaf | 2000 | 2000 | 0 | 0 | 1814.06 | 5.76 | 0 |
| write.leaf | 3 | 3 | 0 | 0 | 84.99 | 29.70 | 345 |

### Instance 2

| File operation | Calls | Successful | ENOENT | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 0 | 1 | 0 | 7.79 | 7.79 | 0 |
| read.branch | 4 | 0 | 4 | 0 | 44.22 | 30.28 | 0 |
| write.config | 2 | 2 | 0 | 0 | 1538.07 | 1421.16 | 733 |
| write.branch | 11 | 11 | 0 | 0 | 16620.85 | 1553.54 | 3645 |
| read.file | 4 | 0 | 4 | 0 | 25.78 | 9.27 | 0 |
| delete.leaf | 2000 | 2000 | 0 | 0 | 1781.40 | 4.95 | 0 |
| write.leaf | 3 | 3 | 0 | 0 | 225.28 | 80.59 | 345 |


DB-to-Disk adapter operation returns at the end of CRUD (mutation returns are admission acknowledgements, not physical writes):

### Instance 1

| Disk API operation | Calls | Returned | Failed | Return time (ms) | Max call (ms) |
|---|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 1 | 5.27 | 5.269 |
| write.config | 4 | 4 | 0 | 0.75 | 0.375 |
| read.branch | 4 | 4 | 4 | 24.12 | 8.919 |
| write.leaf | 3 | 3 | 0 | 0.67 | 0.376 |
| write.branch | 11 | 11 | 0 | 0.50 | 0.078 |
| delete.leaf | 2000 | 2000 | 0 | 97.14 | 8.342 |

### Instance 2

| Disk API operation | Calls | Returned | Failed | Return time (ms) | Max call (ms) |
|---|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 1 | 9.32 | 9.321 |
| write.config | 4 | 4 | 0 | 1.11 | 0.519 |
| read.branch | 4 | 4 | 4 | 44.69 | 30.367 |
| write.leaf | 3 | 3 | 0 | 2.28 | 1.967 |
| write.branch | 11 | 11 | 0 | 0.67 | 0.160 |
| delete.leaf | 2000 | 2000 | 0 | 130.13 | 13.012 |

## Per-instance combined throughput

| Instance | Organization | Requests | Elapsed (ms) | Throughput (ops/s) |
|---:|---|---:|---:|---:|
| 1 | 000000000000000000000001 | 8000 | 1192.70 | 6707.49 |
| 2 | 000000000000000000000002 | 8000 | 1184.74 | 6752.54 |

## Pooled operation results

| CRUD | Acknowledged | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min (ms) | Max (ms) | Request/response throughput (ops/s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 4000 | 0.228 | 0.145 | 0.255 | 2.165 | 0.081 | 76.964 | 8494.74 |
| read | 4000 | 0.079 | 0.043 | 0.082 | 1.304 | 0.022 | 5.793 | 22525.66 |
| update | 4000 | 0.151 | 0.094 | 0.171 | 2.124 | 0.062 | 6.667 | 13070.73 |
| delete | 4000 | 0.091 | 0.049 | 0.085 | 2.119 | 0.024 | 7.998 | 21013.49 |

Latency quantiles use a bounded uniform reservoir of at most 2048 samples per CRUD per instance; they are approximate. Counts, mean, min, and max are accumulated online. The collector retains no response objects and no full timing history.
CRUD wall throughput ends at the final CRUD response. Index draining is measured separately and completes before Disk draining begins. Disk adapter I/O comes from its optional onIO observer; Disk.idle() waits for adapter work, not a remote fsync or EFS durability confirmation.