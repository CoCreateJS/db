# Local DB CRUD request/response benchmark

Status: passed. Dataset: 100,000 records across 2 independent DB instances (50,000 records per organization). Operations: create, read, update, delete. Identity mode: DB-generated UUID and _id; fixture supplied neither.
Each process initialized its own standalone DB. There are no primary/worker roles and no IPC in the measured request path. Persistence: local-disk Disk adapter at instance 1: `/home/ubuntu/.cocreate/db/benchmarks/CoCreateDB/request-response-crud-100000-2x-2026-12-01T16-23-50-624Z`; instance 2: `/home/ubuntu/.cocreate/db/benchmarks/CoCreateDB/request-response-crud-100000-2x-2026-12-01T16-23-50-624Z`.
Each individual local `db.send()` CRUD request was timed. Create fixture construction was outside its timing interval.

- Total acknowledged CRUD requests: 400,000
- Sum of CRUD phase loop times (drain intervals excluded): 117012.40 ms
- Sum of index drain intervals after create, update, and delete: 16357.29 ms
- Sum of persistence drain intervals after create, update, and delete indexing: 91443.64 ms
- Total elapsed through persistence adapter idle(): 223253.40 ms
- Measured request/response interval on the slower instance: 87170.60 ms
- Combined request/response throughput: 4588.70 acknowledged requests/s
- Wall run rate, including fixture and loop overhead: 3418.44 requests/s

## Lifecycle checkpoints

| Instance | CRUD phase | CRUD phase time (ms) | Index backlog at request completion | Persistence backlog at request completion | Index drain (ms) | Persistence backlog at index completion | Persistence I/O in flight at index completion | Persistence drain (ms) | Persistence backlog after drain | Storage errors |
|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | create | 28775.81 | 19280 | 46849 | 6233.41 | 76294 | 16 | 36544.57 | 0 | 0 |
| 1 | update | 30720.67 | 19280 | 32464 | 1954.97 | 52820 | 16 | 40000.59 | 0 | 0 |
| 1 | delete | 36998.49 | 19280 | 46897 | 6520.05 | 75992 | 14 | 14898.49 | 0 | 0 |
| 2 | create | 28881.78 | 19280 | 46849 | 6360.20 | 76291 | 16 | 36159.99 | 0 | 0 |
| 2 | update | 32166.90 | 19280 | 32465 | 3870.93 | 52820 | 16 | 38017.91 | 0 | 0 |
| 2 | delete | 33959.15 | 19280 | 46897 | 6126.16 | 75997 | 16 | 15319.79 | 0 | 0 |

## Disk adapter I/O at index completion

### Instance 1

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 0.85 | 0.85 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 22.04 | 13.44 | 0 |
| write.config | 1 | 1 | 0 | 1 | 0 | 0 | 2540.71 | 2540.71 | 453 |
| write.branch | 28118 | 28106 | 12 | 28106 | 0 | 0 | 1166215.54 | 8772.24 | 50703503 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 14.01 | 4.51 | 0 |
| write.leaf | 100003 | 100003 | 0 | 100003 | 0 | 0 | 939546.57 | 786.66 | 52334933 |
| delete.branch | 2045 | 2043 | 2 | 2043 | 0 | 0 | 667102.01 | 2982.80 | 0 |

### Instance 2

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 0.72 | 0.72 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 20.54 | 10.82 | 0 |
| write.config | 1 | 1 | 0 | 1 | 0 | 0 | 2989.55 | 2989.55 | 453 |
| write.branch | 28118 | 28105 | 13 | 28105 | 0 | 0 | 1210466.50 | 8724.40 | 50706691 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 12.24 | 5.21 | 0 |
| write.leaf | 100003 | 100003 | 0 | 100003 | 0 | 0 | 909754.83 | 108.23 | 52334933 |
| delete.branch | 2041 | 2038 | 3 | 2038 | 0 | 0 | 623251.87 | 2917.04 | 0 |

## Disk adapter I/O after drain

### Instance 1

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 0.85 | 0.85 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 22.04 | 13.44 | 0 |
| write.config | 1 | 1 | 0 | 1 | 0 | 0 | 2540.71 | 2540.71 | 453 |
| write.branch | 28136 | 28136 | 0 | 28136 | 0 | 0 | 1172824.20 | 8772.24 | 50726050 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 14.01 | 4.51 | 0 |
| write.leaf | 100003 | 100003 | 0 | 100003 | 0 | 0 | 939546.57 | 786.66 | 52334933 |
| delete.branch | 28017 | 28017 | 0 | 28017 | 0 | 0 | 710614.83 | 2982.80 | 0 |
| delete.leaf | 50000 | 50000 | 0 | 50000 | 0 | 0 | 101153.98 | 126.57 | 0 |

### Instance 2

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 0.72 | 0.72 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 20.54 | 10.82 | 0 |
| write.config | 1 | 1 | 0 | 1 | 0 | 0 | 2989.55 | 2989.55 | 453 |
| write.branch | 28136 | 28136 | 0 | 28136 | 0 | 0 | 1216832.18 | 8724.40 | 50731891 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 12.24 | 5.21 | 0 |
| write.leaf | 100003 | 100003 | 0 | 100003 | 0 | 0 | 909754.83 | 108.23 | 52334933 |
| delete.branch | 28017 | 28017 | 0 | 28017 | 0 | 0 | 662482.26 | 2917.04 | 0 |
| delete.leaf | 50000 | 50000 | 0 | 50000 | 0 | 0 | 115892.85 | 103.83 | 0 |


DB-to-persistence adapter operation returns at the end of CRUD (mutation returns are admission acknowledgements, not completed storage writes):

### Instance 1

| Persistence API operation | Calls | Returned | Failed | Return time (ms) | Max call (ms) |
|---|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 1 | 2.18 | 2.180 |
| write.config | 1 | 1 | 0 | 0.37 | 0.367 |
| read.branch | 4 | 4 | 4 | 24.54 | 13.559 |
| write.leaf | 100003 | 100003 | 0 | 3514.26 | 73.251 |
| write.branch | 54228 | 54228 | 0 | 1208.58 | 37.833 |
| delete.branch | 28017 | 28017 | 0 | 700.90 | 43.135 |
| delete.leaf | 50000 | 50000 | 0 | 1846.35 | 38.148 |

### Instance 2

| Persistence API operation | Calls | Returned | Failed | Return time (ms) | Max call (ms) |
|---|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 1 | 1.98 | 1.982 |
| write.config | 1 | 1 | 0 | 0.41 | 0.408 |
| read.branch | 4 | 4 | 4 | 20.95 | 10.931 |
| write.leaf | 100003 | 100003 | 0 | 4307.12 | 39.235 |
| write.branch | 54246 | 54246 | 0 | 1243.31 | 64.958 |
| delete.branch | 28017 | 28017 | 0 | 599.00 | 15.400 |
| delete.leaf | 50000 | 50000 | 0 | 1771.82 | 34.268 |

## Per-instance combined throughput

| Instance | Organization | Requests | Elapsed (ms) | Throughput (ops/s) |
|---:|---|---:|---:|---:|
| 1 | 01a22f4b24927248847825cdabbfcb2e | 200000 | 117012.40 | 1709.22 |
| 2 | 01a22f4b249277ae9a7a675d0886b794 | 200000 | 115531.85 | 1731.12 |

## Pooled operation results

| CRUD | Acknowledged | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min (ms) | Max (ms) | Request/response throughput (ops/s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 100000 | 0.376 | 0.314 | 0.394 | 2.405 | 0.175 | 52.387 | 5291.87 |
| read | 100000 | 0.401 | 0.227 | 2.313 | 2.428 | 0.138 | 11.393 | 4977.77 |
| update | 100000 | 0.527 | 0.297 | 2.425 | 3.280 | 0.200 | 49.025 | 3752.30 |
| delete | 100000 | 0.421 | 0.245 | 2.322 | 2.621 | 0.151 | 21.512 | 4643.80 |

Latency quantiles use a bounded uniform reservoir of at most 2048 samples per CRUD per instance; they are approximate. Counts, mean, min, and max are accumulated online. The collector retains no response objects and no full timing history.
This fixture drains index and persistence after create, update, and delete phases so each final leaf state reaches its assigned storage before the next mutation phase. Individual CRUD latency excludes fixture construction. Disk adapter I/O comes from its optional onIO observer. Persistence adapter idle waits for adapter work, not a remote durability confirmation.