# Local DB CRUD request/response benchmark

Status: passed. Dataset: 4,000 records across 2 independent DB instances (2,000 records per organization). Operations: create, read, update, delete. Identity mode: DB-generated UUID and _id; fixture supplied neither.
Each process initialized its own standalone DB. There are no primary/worker roles and no IPC in the measured request path. Persistence: NFS via Disk adapter at instance 1: `/mnt/efs/db/CoCreateDB/benchmarks/request-response-nfs-4000-2x-2026-11-30-delete10pct/org-1`; instance 2: `/home/ubuntu/Dev/CoCreateJS/modules/db/efs/CoCreateDB/benchmarks/request-response-nfs-4000-2x-2026-11-30-delete10pct/org-2`.
Each individual local `db.send()` CRUD request was timed. Create fixture construction was outside its timing interval.

- Total acknowledged CRUD requests: 12,400
- Sum of CRUD phase loop times (drain intervals excluded): 918.53 ms
- Sum of index drain intervals after create, update, and delete: 1684.49 ms
- Sum of Disk drain intervals after create, update, and delete indexing: 309908.15 ms
- Total elapsed through Disk.idle(): 312544.43 ms
- Measured request/response interval on the slower instance: 841.75 ms
- Combined request/response throughput: 14731.24 acknowledged requests/s
- Wall run rate, including fixture and loop overhead: 13499.86 requests/s

## Lifecycle checkpoints

| Instance | CRUD phase | CRUD phase time (ms) | Index backlog at request completion | Persistence backlog at request completion | Index drain (ms) | Persistence backlog at index completion | Disk writes in flight at index completion | Disk drain (ms) | Persistence backlog after drain | Disk errors |
|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | create | 476.19 | 2000 | 15 | 784.04 | 3016 | 16 | 30993.06 | 0 | 0 |
| 1 | update | 251.23 | 2000 | 0 | 174.92 | 2110 | 16 | 24961.01 | 0 | 0 |
| 1 | delete | 10.06 | 200 | 0 | 132.73 | 433 | 16 | 3694.57 | 0 | 0 |
| 2 | create | 551.76 | 2000 | 15 | 853.25 | 3017 | 16 | 157103.07 | 0 | 0 |
| 2 | update | 263.93 | 2000 | 0 | 441.10 | 2110 | 16 | 134975.12 | 0 | 0 |
| 2 | delete | 12.30 | 200 | 0 | 390.14 | 431 | 15 | 17829.96 | 0 | 0 |

## Disk adapter I/O at index completion

### Instance 1

| File operation | Started | Completed | In flight | Successful | ENOENT | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 3.70 | 3.70 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 26.60 | 13.42 | 0 |
| write.config | 2 | 2 | 0 | 2 | 0 | 0 | 1313.94 | 1242.50 | 733 |
| write.branch | 1076 | 1076 | 0 | 1076 | 0 | 0 | 187427.93 | 1337.10 | 1982404 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 7.73 | 2.14 | 0 |
| write.leaf | 4003 | 4003 | 0 | 4003 | 0 | 0 | 715399.52 | 293.98 | 2056341 |
| delete.branch | 89 | 73 | 16 | 73 | 0 | 0 | 4839.79 | 120.08 | 0 |

### Instance 2

| File operation | Started | Completed | In flight | Successful | ENOENT | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 4.43 | 4.43 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 70.76 | 55.93 | 0 |
| write.config | 2 | 2 | 0 | 2 | 0 | 0 | 1618.73 | 1409.88 | 733 |
| write.branch | 1076 | 1076 | 0 | 1076 | 0 | 0 | 920899.83 | 1691.70 | 1982404 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 30.38 | 9.43 | 0 |
| write.leaf | 4003 | 4003 | 0 | 4003 | 0 | 0 | 3738242.12 | 1459.42 | 2056341 |
| delete.branch | 88 | 73 | 15 | 73 | 0 | 0 | 19937.96 | 463.83 | 0 |

## Disk adapter I/O after drain

### Instance 1

| File operation | Started | Completed | In flight | Successful | ENOENT | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 3.70 | 3.70 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 26.60 | 13.42 | 0 |
| write.config | 2 | 2 | 0 | 2 | 0 | 0 | 1313.94 | 1242.50 | 733 |
| write.branch | 1258 | 1258 | 0 | 1258 | 0 | 0 | 222907.20 | 1337.10 | 2426201 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 7.73 | 2.14 | 0 |
| write.leaf | 4003 | 4003 | 0 | 4003 | 0 | 0 | 715399.52 | 293.98 | 2056341 |
| delete.branch | 124 | 124 | 0 | 124 | 0 | 0 | 9488.84 | 120.08 | 0 |
| delete.leaf | 200 | 200 | 0 | 200 | 0 | 0 | 17814.82 | 111.31 | 0 |

### Instance 2

| File operation | Started | Completed | In flight | Successful | ENOENT | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 4.43 | 4.43 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 70.76 | 55.93 | 0 |
| write.config | 2 | 2 | 0 | 2 | 0 | 0 | 1618.73 | 1409.88 | 733 |
| write.branch | 1254 | 1254 | 0 | 1254 | 0 | 0 | 1090006.56 | 1691.70 | 2422295 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 30.38 | 9.43 | 0 |
| write.leaf | 4003 | 4003 | 0 | 4003 | 0 | 0 | 3738242.12 | 1459.42 | 2056341 |
| delete.branch | 126 | 126 | 0 | 126 | 0 | 0 | 41910.93 | 514.76 | 0 |
| delete.leaf | 200 | 200 | 0 | 200 | 0 | 0 | 89331.16 | 582.62 | 0 |


DB-to-Disk adapter operation returns at the end of CRUD (mutation returns are admission acknowledgements, not physical writes):

### Instance 1

| Disk API operation | Calls | Returned | Failed | Return time (ms) | Max call (ms) |
|---|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 1 | 5.28 | 5.282 |
| write.config | 4 | 4 | 0 | 0.86 | 0.398 |
| read.branch | 4 | 4 | 4 | 27.12 | 13.516 |
| write.leaf | 4003 | 4003 | 0 | 162.01 | 20.651 |
| write.branch | 1374 | 1374 | 0 | 23.74 | 2.650 |
| delete.branch | 124 | 124 | 0 | 1.44 | 0.078 |
| delete.leaf | 200 | 200 | 0 | 4.20 | 0.143 |

### Instance 2

| Disk API operation | Calls | Returned | Failed | Return time (ms) | Max call (ms) |
|---|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 1 | 5.90 | 5.898 |
| write.config | 4 | 4 | 0 | 0.93 | 0.403 |
| read.branch | 4 | 4 | 4 | 73.23 | 56.034 |
| write.leaf | 4003 | 4003 | 0 | 170.33 | 9.665 |
| write.branch | 1370 | 1370 | 0 | 23.31 | 2.073 |
| delete.branch | 126 | 126 | 0 | 1.52 | 0.097 |
| delete.leaf | 200 | 200 | 0 | 3.51 | 0.148 |

## Per-instance combined throughput

| Instance | Organization | Requests | Elapsed (ms) | Throughput (ops/s) |
|---:|---|---:|---:|---:|
| 1 | 000000000000000000000001 | 6200 | 845.56 | 7332.45 |
| 2 | 000000000000000000000002 | 6200 | 918.53 | 6749.93 |

## Pooled operation results

| CRUD | Acknowledged | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min (ms) | Max (ms) | Request/response throughput (ops/s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 4000 | 0.229 | 0.135 | 0.268 | 2.094 | 0.087 | 95.126 | 8169.63 |
| read | 4000 | 0.046 | 0.035 | 0.085 | 0.149 | 0.021 | 2.393 | 39899.73 |
| update | 4000 | 0.125 | 0.099 | 0.200 | 0.455 | 0.075 | 4.357 | 15653.49 |
| delete | 400 | 0.053 | 0.047 | 0.084 | 0.139 | 0.035 | 0.569 | 34186.25 |

Latency quantiles use a bounded uniform reservoir of at most 2048 samples per CRUD per instance; they are approximate. Counts, mean, min, and max are accumulated online. The collector retains no response objects and no full timing history.
This fixture drains index and Disk after create, update, and delete phases so each final leaf state reaches its assigned filesystem before the next mutation phase. Individual CRUD latency excludes fixture construction. Disk adapter I/O comes from its optional onIO observer; Disk.idle() waits for adapter work, not a remote fsync or EFS durability confirmation.