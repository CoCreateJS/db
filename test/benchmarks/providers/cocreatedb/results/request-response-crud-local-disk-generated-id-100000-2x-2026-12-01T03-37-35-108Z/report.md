# Local DB CRUD request/response benchmark

Status: passed. Dataset: 100,000 records across 2 independent DB instances (50,000 records per organization). Operations: create, read, update, delete. Identity mode: DB-generated UUID and _id; fixture supplied neither.
Each process initialized its own standalone DB. There are no primary/worker roles and no IPC in the measured request path. Persistence: local-disk persistence adapter at instance 1: `/home/ubuntu/.cocreate/db/benchmarks/CoCreateDB/request-response-crud-100000-2x-2026-12-01T03-37-35-108Z`; instance 2: `/home/ubuntu/.cocreate/db/benchmarks/CoCreateDB/request-response-crud-100000-2x-2026-12-01T03-37-35-108Z`.
Each individual local `db.send()` CRUD request was timed. Create fixture construction was outside its timing interval.

- Total acknowledged CRUD requests: 400,000
- Sum of CRUD phase loop times (drain intervals excluded): 86535.43 ms
- Sum of index drain intervals after create, update, and delete: 11698.24 ms
- Sum of persistence drain intervals after create, update, and delete indexing: 74609.35 ms
- Total elapsed through persistence adapter idle(): 172620.82 ms
- Measured request/response interval on the slower instance: 63092.70 ms
- Combined request/response throughput: 6339.88 acknowledged requests/s
- Wall run rate, including fixture and loop overhead: 4622.38 requests/s

## Lifecycle checkpoints

| Instance | CRUD phase | CRUD phase time (ms) | Index backlog at request completion | Persistence backlog at request completion | Index drain (ms) | Persistence backlog at index completion | Persistence I/O in flight at index completion | Persistence drain (ms) | Persistence backlog after drain | Storage errors |
|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | create | 28233.11 | 19280 | 46849 | 5450.16 | 76291 | 16 | 29378.96 | 0 | 0 |
| 1 | update | 21946.99 | 19280 | 32464 | 1726.06 | 52820 | 16 | 34829.49 | 0 | 0 |
| 1 | delete | 22703.31 | 19280 | 46897 | 4445.40 | 75985 | 14 | 10205.53 | 0 | 0 |
| 2 | create | 28624.15 | 19280 | 46847 | 5339.79 | 76291 | 16 | 29403.42 | 0 | 0 |
| 2 | update | 21695.20 | 19280 | 32464 | 2016.58 | 52688 | 16 | 34703.43 | 0 | 0 |
| 2 | delete | 22264.87 | 19280 | 46897 | 4341.87 | 75993 | 16 | 10502.50 | 0 | 0 |

## Disk adapter I/O at index completion

### Instance 1

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 2.26 | 2.26 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 15.48 | 9.04 | 0 |
| write.config | 1 | 1 | 0 | 1 | 0 | 0 | 2526.13 | 2526.13 | 453 |
| write.branch | 28118 | 28112 | 6 | 28112 | 0 | 0 | 925474.20 | 8563.57 | 50716042 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 12.73 | 4.92 | 0 |
| write.leaf | 100003 | 100003 | 0 | 100003 | 0 | 0 | 817531.73 | 522.31 | 52334933 |
| delete.branch | 2058 | 2050 | 8 | 2050 | 0 | 0 | 414812.44 | 2040.87 | 0 |

### Instance 2

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 1.47 | 1.47 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 15.16 | 9.19 | 0 |
| write.config | 1 | 1 | 0 | 1 | 0 | 0 | 2479.89 | 2479.89 | 453 |
| write.branch | 28118 | 28102 | 16 | 28102 | 0 | 0 | 953342.59 | 8660.97 | 50696451 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 6.54 | 2.27 | 0 |
| write.leaf | 100003 | 100003 | 0 | 100003 | 0 | 0 | 807674.41 | 530.79 | 52334933 |
| delete.branch | 2042 | 2042 | 0 | 2042 | 0 | 0 | 440314.09 | 2303.07 | 0 |

## Disk adapter I/O after drain

### Instance 1

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 2.26 | 2.26 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 15.48 | 9.04 | 0 |
| write.config | 1 | 1 | 0 | 1 | 0 | 0 | 2526.13 | 2526.13 | 453 |
| write.branch | 28136 | 28136 | 0 | 28136 | 0 | 0 | 926627.48 | 8563.57 | 50726050 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 12.73 | 4.92 | 0 |
| write.leaf | 100003 | 100003 | 0 | 100003 | 0 | 0 | 817531.73 | 522.31 | 52334933 |
| delete.branch | 28017 | 28017 | 0 | 28017 | 0 | 0 | 447024.76 | 2040.87 | 0 |
| delete.leaf | 50000 | 50000 | 0 | 50000 | 0 | 0 | 60804.03 | 143.01 | 0 |

### Instance 2

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 1.47 | 1.47 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 15.16 | 9.19 | 0 |
| write.config | 1 | 1 | 0 | 1 | 0 | 0 | 2479.89 | 2479.89 | 453 |
| write.branch | 28136 | 28136 | 0 | 28136 | 0 | 0 | 960107.12 | 8660.97 | 50726050 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 6.54 | 2.27 | 0 |
| write.leaf | 100003 | 100003 | 0 | 100003 | 0 | 0 | 807674.41 | 530.79 | 52334933 |
| delete.branch | 28017 | 28017 | 0 | 28017 | 0 | 0 | 472727.15 | 2303.07 | 0 |
| delete.leaf | 50000 | 50000 | 0 | 50000 | 0 | 0 | 62157.24 | 133.01 | 0 |


DB-to-persistence adapter operation returns at the end of CRUD (mutation returns are admission acknowledgements, not completed storage writes):

### Instance 1

| Persistence API operation | Calls | Returned | Failed | Return time (ms) | Max call (ms) |
|---|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 1 | 5.93 | 5.932 |
| write.config | 1 | 1 | 0 | 0.37 | 0.371 |
| read.branch | 4 | 4 | 4 | 15.94 | 9.234 |
| write.leaf | 100003 | 100003 | 0 | 3013.64 | 25.094 |
| write.branch | 54226 | 54226 | 0 | 1074.33 | 53.417 |
| delete.branch | 28017 | 28017 | 0 | 476.11 | 43.540 |
| delete.leaf | 50000 | 50000 | 0 | 1253.21 | 11.033 |

### Instance 2

| Persistence API operation | Calls | Returned | Failed | Return time (ms) | Max call (ms) |
|---|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 1 | 4.87 | 4.870 |
| write.config | 1 | 1 | 0 | 1.97 | 1.968 |
| read.branch | 4 | 4 | 4 | 15.64 | 9.336 |
| write.leaf | 100003 | 100003 | 0 | 2986.65 | 31.929 |
| write.branch | 54226 | 54226 | 0 | 1064.29 | 48.646 |
| delete.branch | 28017 | 28017 | 0 | 451.65 | 23.957 |
| delete.leaf | 50000 | 50000 | 0 | 1286.42 | 32.422 |

## Per-instance combined throughput

| Instance | Organization | Requests | Elapsed (ms) | Throughput (ops/s) |
|---:|---|---:|---:|---:|
| 1 | 01a22f4b24927248847825cdabbfcb2e | 200000 | 86535.43 | 2311.19 |
| 2 | 01a22f4b249277ae9a7a675d0886b794 | 200000 | 85744.97 | 2332.50 |

## Pooled operation results

| CRUD | Acknowledged | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min (ms) | Max (ms) | Request/response throughput (ops/s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 100000 | 0.372 | 0.314 | 0.399 | 1.797 | 0.198 | 50.218 | 5327.59 |
| read | 100000 | 0.257 | 0.232 | 0.272 | 0.809 | 0.138 | 16.561 | 7783.46 |
| update | 100000 | 0.360 | 0.305 | 0.375 | 2.283 | 0.183 | 22.234 | 5536.72 |
| delete | 100000 | 0.272 | 0.249 | 0.295 | 0.717 | 0.148 | 10.211 | 7319.35 |

Latency quantiles use a bounded uniform reservoir of at most 2048 samples per CRUD per instance; they are approximate. Counts, mean, min, and max are accumulated online. The collector retains no response objects and no full timing history.
This fixture drains index and persistence after create, update, and delete phases so each final leaf state reaches its assigned storage before the next mutation phase. Individual CRUD latency excludes fixture construction. Disk adapter I/O comes from its optional onIO observer. Persistence adapter idle waits for adapter work, not a remote durability confirmation.