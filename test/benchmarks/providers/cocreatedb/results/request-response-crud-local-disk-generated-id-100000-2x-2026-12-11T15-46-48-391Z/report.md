# Local DB CRUD request/response benchmark

Status: passed. Dataset: 100,000 records across 2 independent DB instances (50,000 records per organization). Operations: create, read, update, delete. Identity mode: DB-generated UUID and _id; fixture supplied neither.
Each process initialized its own standalone DB. There are no primary/worker roles and no IPC in the measured request path. Persistence: local-disk local persistence at instance 1: `/tmp/cocreate-db-awareness-100k/request-response-crud-100000-2x-2026-12-11T15-46-48-391Z`; instance 2: `/tmp/cocreate-db-awareness-100k/request-response-crud-100000-2x-2026-12-11T15-46-48-391Z`.
Each individual local `db.execute()` CRUD request was timed. Create fixture construction was outside its timing interval.

- Total acknowledged CRUD requests: 400,000
- Sum of CRUD phase loop times (drain intervals excluded): 36217.39 ms
- Sum of index drain intervals after create, update, and delete: 32516.66 ms
- Sum of persistence drain intervals after create, update, and delete indexing: 67020.48 ms
- Total elapsed through persistence adapter idle(): 134571.79 ms
- Measured request/response interval on the slower instance: 22716.44 ms
- Combined request/response throughput: 17608.40 acknowledged requests/s
- Wall run rate, including fixture and loop overhead: 11044.42 requests/s

## Lifecycle checkpoints

| Instance | CRUD phase | CRUD phase time (ms) | Index backlog at request completion | Persistence backlog at request completion | Index drain (ms) | Persistence backlog at index completion | Persistence I/O in flight at index completion | Persistence drain (ms) | Persistence backlog after drain | Storage errors |
|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | create | 16394.97 | 39760 | 15591 | 13968.23 | 76117 | 14 | 22715.84 | 0 | 0 |
| 1 | update | 8176.90 | 39760 | 10785 | 3015.47 | 52531 | 16 | 32518.92 | 0 | 0 |
| 1 | delete | 9111.54 | 39760 | 15893 | 13577.01 | 75994 | 16 | 11583.94 | 0 | 0 |
| 2 | create | 15613.90 | 39760 | 15604 | 15249.97 | 76119 | 16 | 23486.00 | 0 | 0 |
| 2 | update | 8287.28 | 39760 | 10793 | 3149.79 | 52628 | 16 | 33165.68 | 0 | 0 |
| 2 | delete | 8779.37 | 39760 | 15893 | 14116.90 | 75994 | 16 | 10368.79 | 0 | 0 |

## Local persistence I/O at index completion

### Instance 1

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 0.76 | 0.76 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 15.88 | 7.13 | 0 |
| write.config | 1 | 1 | 0 | 1 | 0 | 0 | 22.89 | 22.89 | 453 |
| write.branch | 28192 | 28176 | 16 | 28176 | 0 | 0 | 687700.09 | 9739.83 | 50954875 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 32.89 | 10.77 | 0 |
| write.leaf | 100003 | 100003 | 0 | 100003 | 0 | 0 | 679707.13 | 533.15 | 52334936 |
| delete.branch | 2041 | 2041 | 0 | 2041 | 0 | 0 | 314877.86 | 1564.87 | 0 |

### Instance 2

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 1.02 | 1.02 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 19.02 | 6.92 | 0 |
| write.config | 1 | 1 | 0 | 1 | 0 | 0 | 30.11 | 30.11 | 453 |
| write.branch | 28192 | 28176 | 16 | 28176 | 0 | 0 | 709732.19 | 9617.65 | 50955056 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 8.19 | 2.57 | 0 |
| write.leaf | 100003 | 100003 | 0 | 100003 | 0 | 0 | 688922.11 | 537.18 | 52334936 |
| delete.branch | 2041 | 2041 | 0 | 2041 | 0 | 0 | 314353.52 | 1568.01 | 0 |

## Local persistence I/O after drain

### Instance 1

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 0.76 | 0.76 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 15.88 | 7.13 | 0 |
| write.config | 1 | 1 | 0 | 1 | 0 | 0 | 22.89 | 22.89 | 453 |
| write.branch | 28210 | 28210 | 0 | 28210 | 0 | 0 | 693605.70 | 9739.83 | 50972539 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 32.89 | 10.77 | 0 |
| write.leaf | 100003 | 100003 | 0 | 100003 | 0 | 0 | 679707.13 | 533.15 | 52334936 |
| delete.branch | 28017 | 28017 | 0 | 28017 | 0 | 0 | 347271.15 | 1564.87 | 0 |
| delete.leaf | 50000 | 50000 | 0 | 50000 | 0 | 0 | 80421.68 | 132.05 | 0 |

### Instance 2

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 1.02 | 1.02 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 19.02 | 6.92 | 0 |
| write.config | 1 | 1 | 0 | 1 | 0 | 0 | 30.11 | 30.11 | 453 |
| write.branch | 28210 | 28210 | 0 | 28210 | 0 | 0 | 713626.41 | 9617.65 | 50972720 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 8.19 | 2.57 | 0 |
| write.leaf | 100003 | 100003 | 0 | 100003 | 0 | 0 | 688922.11 | 537.18 | 52334936 |
| delete.branch | 28017 | 28017 | 0 | 28017 | 0 | 0 | 352273.68 | 1568.01 | 0 |
| delete.leaf | 50000 | 50000 | 0 | 50000 | 0 | 0 | 68182.41 | 133.64 | 0 |


DB-to-persistence adapter operation returns at the end of CRUD (mutation returns are admission acknowledgements, not completed storage writes):

### Instance 1

| Persistence API operation | Calls | Returned | Failed | Return time (ms) | Max call (ms) |
|---|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 1 | 2.28 | 2.283 |
| write.config | 1 | 1 | 0 | 0.42 | 0.420 |
| read.branch | 4 | 4 | 4 | 16.27 | 7.215 |
| write.leaf | 100003 | 100003 | 0 | 2504.81 | 44.521 |
| write.branch | 54297 | 54297 | 0 | 846.98 | 45.546 |
| delete.branch | 28017 | 28017 | 0 | 313.03 | 5.694 |
| delete.leaf | 50000 | 50000 | 0 | 1077.11 | 15.382 |

### Instance 2

| Persistence API operation | Calls | Returned | Failed | Return time (ms) | Max call (ms) |
|---|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 1 | 2.65 | 2.648 |
| write.config | 1 | 1 | 0 | 0.41 | 0.413 |
| read.branch | 4 | 4 | 4 | 19.44 | 7.014 |
| write.leaf | 100003 | 100003 | 0 | 2412.80 | 33.996 |
| write.branch | 54277 | 54277 | 0 | 1017.92 | 35.368 |
| delete.branch | 28017 | 28017 | 0 | 324.58 | 11.554 |
| delete.leaf | 50000 | 50000 | 0 | 1104.31 | 10.247 |

## Per-instance combined throughput

| Instance | Organization | Requests | Elapsed (ms) | Throughput (ops/s) |
|---:|---|---:|---:|---:|
| 1 | 01a22f4b24927248847825cdabbfcb2e | 200000 | 36217.39 | 5522.21 |
| 2 | 01a22f4b249277ae9a7a675d0886b794 | 200000 | 34981.81 | 5717.26 |

## Pooled operation results

| CRUD | Acknowledged | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min (ms) | Max (ms) | Request/response throughput (ops/s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 100000 | 0.203 | 0.096 | 0.269 | 2.542 | 0.052 | 56.884 | 9750.86 |
| read | 100000 | 0.041 | 0.023 | 0.037 | 0.110 | 0.012 | 12.126 | 46265.58 |
| update | 100000 | 0.137 | 0.088 | 0.140 | 2.187 | 0.046 | 16.653 | 14631.27 |
| delete | 100000 | 0.068 | 0.042 | 0.071 | 0.499 | 0.022 | 13.131 | 28792.77 |

Latency quantiles use a bounded uniform reservoir of at most 2048 samples per CRUD per instance; they are approximate. Counts, mean, min, and max are accumulated online. The collector retains no response objects and no full timing history.
This fixture drains index and persistence after create, update, and delete phases so each final leaf state reaches its assigned storage before the next mutation phase. Individual CRUD latency excludes fixture construction. Filesystem I/O comes from its optional onIO observer. Persistence adapter idle waits for adapter work, not a remote durability confirmation.