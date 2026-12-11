# Local DB CRUD request/response benchmark

Status: passed. Dataset: 100,000 records across 2 independent DB instances (50,000 records per organization). Operations: create, read, update, delete. Identity mode: DB-generated UUID and _id; fixture supplied neither.
Each process initialized its own standalone DB. There are no primary/worker roles and no IPC in the measured request path. Persistence: local-disk Disk adapter at instance 1: `/home/ubuntu/.cocreate/db/benchmarks/CoCreateDB/request-response-crud-100000-2x-2026-12-01T16-38-25-966Z`; instance 2: `/home/ubuntu/.cocreate/db/benchmarks/CoCreateDB/request-response-crud-100000-2x-2026-12-01T16-38-25-966Z`.
Each individual local `db.execute()` CRUD request was timed. Create fixture construction was outside its timing interval.

- Total acknowledged CRUD requests: 400,000
- Sum of CRUD phase loop times (drain intervals excluded): 121329.15 ms
- Sum of index drain intervals after create, update, and delete: 19116.03 ms
- Sum of persistence drain intervals after create, update, and delete indexing: 98172.96 ms
- Total elapsed through persistence adapter idle(): 237783.23 ms
- Measured request/response interval on the slower instance: 89912.64 ms
- Combined request/response throughput: 4448.76 acknowledged requests/s
- Wall run rate, including fixture and loop overhead: 3296.82 requests/s

## Lifecycle checkpoints

| Instance | CRUD phase | CRUD phase time (ms) | Index backlog at request completion | Persistence backlog at request completion | Index drain (ms) | Persistence backlog at index completion | Persistence I/O in flight at index completion | Persistence drain (ms) | Persistence backlog after drain | Storage errors |
|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | create | 38871.13 | 19280 | 46849 | 8018.71 | 76293 | 15 | 46884.64 | 0 | 0 |
| 1 | update | 28849.61 | 19280 | 32464 | 3481.85 | 52825 | 16 | 34013.24 | 0 | 0 |
| 1 | delete | 34085.08 | 19280 | 46897 | 6258.92 | 75993 | 16 | 15392.97 | 0 | 0 |
| 2 | create | 39971.05 | 19280 | 46849 | 8637.55 | 76288 | 16 | 45404.55 | 0 | 0 |
| 2 | update | 29599.81 | 19280 | 32464 | 3104.05 | 52634 | 16 | 37217.89 | 0 | 0 |
| 2 | delete | 32041.66 | 19280 | 46897 | 7374.43 | 75993 | 16 | 15550.52 | 0 | 0 |

## Disk adapter I/O at index completion

### Instance 1

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 1.15 | 1.15 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 35.22 | 19.38 | 0 |
| write.config | 1 | 1 | 0 | 1 | 0 | 0 | 3478.21 | 3478.21 | 453 |
| write.branch | 28118 | 28102 | 16 | 28102 | 0 | 0 | 1367682.10 | 11306.50 | 50696451 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 25.56 | 6.68 | 0 |
| write.leaf | 100003 | 100003 | 0 | 100003 | 0 | 0 | 957035.81 | 591.99 | 52334933 |
| delete.branch | 2042 | 2042 | 0 | 2042 | 0 | 0 | 609305.61 | 3184.02 | 0 |

### Instance 2

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 2.62 | 2.62 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 36.29 | 13.04 | 0 |
| write.config | 1 | 1 | 0 | 1 | 0 | 0 | 3472.25 | 3472.25 | 453 |
| write.branch | 28118 | 28102 | 16 | 28102 | 0 | 0 | 1368535.26 | 11567.08 | 50696451 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 14.21 | 4.43 | 0 |
| write.leaf | 100003 | 100003 | 0 | 100003 | 0 | 0 | 993477.67 | 137.24 | 52334933 |
| delete.branch | 2042 | 2042 | 0 | 2042 | 0 | 0 | 602231.56 | 2652.82 | 0 |

## Disk adapter I/O after drain

### Instance 1

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 1.15 | 1.15 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 35.22 | 19.38 | 0 |
| write.config | 1 | 1 | 0 | 1 | 0 | 0 | 3478.21 | 3478.21 | 453 |
| write.branch | 28136 | 28136 | 0 | 28136 | 0 | 0 | 1376830.02 | 11306.50 | 50726050 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 25.56 | 6.68 | 0 |
| write.leaf | 100003 | 100003 | 0 | 100003 | 0 | 0 | 957035.81 | 591.99 | 52334933 |
| delete.branch | 28017 | 28017 | 0 | 28017 | 0 | 0 | 648747.30 | 3184.02 | 0 |
| delete.leaf | 50000 | 50000 | 0 | 50000 | 0 | 0 | 116072.63 | 139.09 | 0 |

### Instance 2

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 2.62 | 2.62 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 36.29 | 13.04 | 0 |
| write.config | 1 | 1 | 0 | 1 | 0 | 0 | 3472.25 | 3472.25 | 453 |
| write.branch | 28136 | 28136 | 0 | 28136 | 0 | 0 | 1385918.83 | 11567.08 | 50726050 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 14.21 | 4.43 | 0 |
| write.leaf | 100003 | 100003 | 0 | 100003 | 0 | 0 | 993477.67 | 137.24 | 52334933 |
| delete.branch | 28017 | 28017 | 0 | 28017 | 0 | 0 | 644725.01 | 2652.82 | 0 |
| delete.leaf | 50000 | 50000 | 0 | 50000 | 0 | 0 | 102580.05 | 136.40 | 0 |


DB-to-persistence adapter operation returns at the end of CRUD (mutation returns are admission acknowledgements, not completed storage writes):

### Instance 1

| Persistence API operation | Calls | Returned | Failed | Return time (ms) | Max call (ms) |
|---|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 1 | 3.51 | 3.506 |
| write.config | 1 | 1 | 0 | 0.35 | 0.353 |
| read.branch | 4 | 4 | 4 | 35.74 | 19.566 |
| write.leaf | 100003 | 100003 | 0 | 4345.56 | 47.105 |
| write.branch | 54226 | 54226 | 0 | 1349.48 | 45.175 |
| delete.branch | 28017 | 28017 | 0 | 616.89 | 21.019 |
| delete.leaf | 50000 | 50000 | 0 | 1735.02 | 10.210 |

### Instance 2

| Persistence API operation | Calls | Returned | Failed | Return time (ms) | Max call (ms) |
|---|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 1 | 6.03 | 6.031 |
| write.config | 1 | 1 | 0 | 2.48 | 2.480 |
| read.branch | 4 | 4 | 4 | 36.81 | 13.153 |
| write.leaf | 100003 | 100003 | 0 | 4525.95 | 49.228 |
| write.branch | 54228 | 54228 | 0 | 1447.11 | 66.392 |
| delete.branch | 28017 | 28017 | 0 | 697.20 | 23.128 |
| delete.leaf | 50000 | 50000 | 0 | 1785.59 | 10.156 |

## Per-instance combined throughput

| Instance | Organization | Requests | Elapsed (ms) | Throughput (ops/s) |
|---:|---|---:|---:|---:|
| 1 | 01a22f4b24927248847825cdabbfcb2e | 200000 | 121329.15 | 1648.41 |
| 2 | 01a22f4b249277ae9a7a675d0886b794 | 200000 | 120397.70 | 1661.16 |

## Pooled operation results

| CRUD | Acknowledged | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min (ms) | Max (ms) | Request/response throughput (ops/s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 100000 | 0.517 | 0.299 | 2.387 | 2.601 | 0.171 | 86.245 | 3857.20 |
| read | 100000 | 0.373 | 0.220 | 2.285 | 2.417 | 0.138 | 10.413 | 5259.81 |
| update | 100000 | 0.478 | 0.288 | 2.369 | 2.528 | 0.182 | 25.670 | 4132.66 |
| delete | 100000 | 0.406 | 0.235 | 2.310 | 2.494 | 0.161 | 14.841 | 4812.89 |

Latency quantiles use a bounded uniform reservoir of at most 2048 samples per CRUD per instance; they are approximate. Counts, mean, min, and max are accumulated online. The collector retains no response objects and no full timing history.
This fixture drains index and persistence after create, update, and delete phases so each final leaf state reaches its assigned storage before the next mutation phase. Individual CRUD latency excludes fixture construction. Disk adapter I/O comes from its optional onIO observer. Persistence adapter idle waits for adapter work, not a remote durability confirmation.