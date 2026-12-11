# Local DB CRUD request/response benchmark

Status: passed. Dataset: 100,000 records across 2 independent DB instances (50,000 records per organization). Operations: create, read, update, delete. Identity mode: DB-generated UUID and _id; fixture supplied neither.
Each process initialized its own standalone DB. There are no primary/worker roles and no IPC in the measured request path. Persistence: local-disk local persistence at instance 1: `/home/ubuntu/.cocreate/db/benchmarks/CoCreateDB/request-response-crud-100000-2x-2026-12-01T18-00-15-799Z`; instance 2: `/home/ubuntu/.cocreate/db/benchmarks/CoCreateDB/request-response-crud-100000-2x-2026-12-01T18-00-15-799Z`.
Each individual local `db.execute()` CRUD request was timed. Create fixture construction was outside its timing interval.

- Total acknowledged CRUD requests: 310,000
- Sum of CRUD phase loop times (drain intervals excluded): 84686.74 ms
- Sum of index drain intervals after create, update, and delete: 9984.39 ms
- Sum of persistence drain intervals after create, update, and delete indexing: 71268.58 ms
- Total elapsed through persistence adapter idle(): 164777.47 ms
- Measured request/response interval on the slower instance: 68111.01 ms
- Combined request/response throughput: 4551.39 acknowledged requests/s
- Wall run rate, including fixture and loop overhead: 3660.55 requests/s

## Lifecycle checkpoints

| Instance | CRUD phase | CRUD phase time (ms) | Index backlog at request completion | Persistence backlog at request completion | Index drain (ms) | Persistence backlog at index completion | Persistence I/O in flight at index completion | Persistence drain (ms) | Persistence backlog after drain | Storage errors |
|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | create | 28820.72 | 19280 | 46849 | 5447.84 | 76291 | 14 | 33306.06 | 0 | 0 |
| 1 | update | 29597.21 | 19280 | 32465 | 3314.24 | 52820 | 16 | 36510.71 | 0 | 0 |
| 1 | delete | 4326.97 | 1928 | 5000 | 1222.30 | 7932 | 16 | 1451.81 | 0 | 0 |
| 2 | create | 28801.05 | 19280 | 46849 | 5330.38 | 76291 | 14 | 33365.29 | 0 | 0 |
| 2 | update | 29958.75 | 19280 | 32464 | 3040.55 | 52820 | 16 | 34190.99 | 0 | 0 |
| 2 | delete | 4960.84 | 1928 | 5000 | 947.51 | 7932 | 16 | 1776.26 | 0 | 0 |

## Local persistence I/O at index completion

### Instance 1

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 0.84 | 0.84 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 33.61 | 14.40 | 0 |
| write.config | 1 | 1 | 0 | 1 | 0 | 0 | 2735.71 | 2735.71 | 453 |
| write.branch | 28039 | 28039 | 0 | 28039 | 0 | 0 | 1045777.77 | 9092.15 | 50425417 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 18.91 | 5.31 | 0 |
| write.leaf | 100003 | 100003 | 0 | 100003 | 0 | 0 | 856875.48 | 198.87 | 52334933 |
| delete.branch | 1640 | 1624 | 16 | 1624 | 0 | 0 | 159988.18 | 2822.25 | 0 |

### Instance 2

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 0.86 | 0.86 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 20.43 | 9.28 | 0 |
| write.config | 1 | 1 | 0 | 1 | 0 | 0 | 2582.14 | 2582.14 | 453 |
| write.branch | 28039 | 28039 | 0 | 28039 | 0 | 0 | 1018610.75 | 8876.79 | 50425234 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 3.92 | 1.08 | 0 |
| write.leaf | 100003 | 100003 | 0 | 100003 | 0 | 0 | 824251.11 | 188.54 | 52334933 |
| delete.branch | 1640 | 1624 | 16 | 1624 | 0 | 0 | 171662.30 | 3097.90 | 0 |

## Local persistence I/O after drain

### Instance 1

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 0.84 | 0.84 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 33.61 | 14.40 | 0 |
| write.config | 1 | 1 | 0 | 1 | 0 | 0 | 2735.71 | 2735.71 | 453 |
| write.branch | 28511 | 28511 | 0 | 28511 | 0 | 0 | 1049088.74 | 9092.15 | 51982313 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 18.91 | 5.31 | 0 |
| write.leaf | 100003 | 100003 | 0 | 100003 | 0 | 0 | 856875.48 | 198.87 | 52334933 |
| delete.branch | 4084 | 4084 | 0 | 4084 | 0 | 0 | 162955.54 | 2822.25 | 0 |
| delete.leaf | 5000 | 5000 | 0 | 5000 | 0 | 0 | 8501.87 | 104.45 | 0 |

### Instance 2

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 0.86 | 0.86 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 20.43 | 9.28 | 0 |
| write.config | 1 | 1 | 0 | 1 | 0 | 0 | 2582.14 | 2582.14 | 453 |
| write.branch | 28511 | 28511 | 0 | 28511 | 0 | 0 | 1024274.53 | 8876.79 | 51982130 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 3.92 | 1.08 | 0 |
| write.leaf | 100003 | 100003 | 0 | 100003 | 0 | 0 | 824251.11 | 188.54 | 52334933 |
| delete.branch | 4084 | 4084 | 0 | 4084 | 0 | 0 | 175777.72 | 3097.90 | 0 |
| delete.leaf | 5000 | 5000 | 0 | 5000 | 0 | 0 | 8973.94 | 44.24 | 0 |


DB-to-persistence adapter operation returns at the end of CRUD (mutation returns are admission acknowledgements, not completed storage writes):

### Instance 1

| Persistence API operation | Calls | Returned | Failed | Return time (ms) | Max call (ms) |
|---|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 1 | 4.45 | 4.452 |
| write.config | 1 | 1 | 0 | 4.10 | 4.103 |
| read.branch | 4 | 4 | 4 | 34.06 | 14.508 |
| write.leaf | 100003 | 100003 | 0 | 3516.76 | 48.456 |
| write.branch | 42173 | 42173 | 0 | 706.46 | 23.864 |
| delete.branch | 4084 | 4084 | 0 | 104.44 | 6.188 |
| delete.leaf | 5000 | 5000 | 0 | 189.01 | 8.251 |

### Instance 2

| Persistence API operation | Calls | Returned | Failed | Return time (ms) | Max call (ms) |
|---|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 1 | 2.41 | 2.414 |
| write.config | 1 | 1 | 0 | 0.39 | 0.387 |
| read.branch | 4 | 4 | 4 | 23.32 | 9.380 |
| write.leaf | 100003 | 100003 | 0 | 3277.41 | 39.078 |
| write.branch | 42166 | 42166 | 0 | 687.95 | 27.486 |
| delete.branch | 4084 | 4084 | 0 | 81.10 | 4.075 |
| delete.leaf | 5000 | 5000 | 0 | 142.03 | 4.679 |

## Per-instance combined throughput

| Instance | Organization | Requests | Elapsed (ms) | Throughput (ops/s) |
|---:|---|---:|---:|---:|
| 1 | 01a22f4b24927248847825cdabbfcb2e | 155000 | 83446.12 | 1857.49 |
| 2 | 01a22f4b249277ae9a7a675d0886b794 | 155000 | 84686.74 | 1830.27 |

## Pooled operation results

| CRUD | Acknowledged | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min (ms) | Max (ms) | Request/response throughput (ops/s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 100000 | 0.374 | 0.316 | 0.404 | 1.567 | 0.179 | 83.436 | 5289.77 |
| read | 100000 | 0.406 | 0.228 | 2.301 | 2.441 | 0.164 | 11.297 | 4895.79 |
| update | 100000 | 0.517 | 0.292 | 2.398 | 2.535 | 0.200 | 43.445 | 3846.00 |
| delete | 10000 | 0.560 | 0.256 | 2.405 | 4.142 | 0.179 | 7.552 | 3177.09 |

Latency quantiles use a bounded uniform reservoir of at most 2048 samples per CRUD per instance; they are approximate. Counts, mean, min, and max are accumulated online. The collector retains no response objects and no full timing history.
This fixture drains index and persistence after create, update, and delete phases so each final leaf state reaches its assigned storage before the next mutation phase. Individual CRUD latency excludes fixture construction. Filesystem I/O comes from its optional onIO observer. Persistence adapter idle waits for adapter work, not a remote durability confirmation.