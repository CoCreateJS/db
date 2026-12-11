# Local DB CRUD request/response benchmark

Status: passed. Dataset: 100,000 records across 2 independent DB instances (50,000 records per organization). Operations: create, read, update, delete. Identity mode: DB-generated UUID and _id; fixture supplied neither.
Each process initialized its own standalone DB. There are no primary/worker roles and no IPC in the measured request path. Persistence: local-disk local persistence at instance 1: `/home/ubuntu/.cocreate/db/benchmarks/CoCreateDB/request-response-crud-100000-2x-2026-12-01T18-10-49-420Z`; instance 2: `/home/ubuntu/.cocreate/db/benchmarks/CoCreateDB/request-response-crud-100000-2x-2026-12-01T18-10-49-420Z`.
Each individual local `db.execute()` CRUD request was timed. Create fixture construction was outside its timing interval.

- Total acknowledged CRUD requests: 310,000
- Sum of CRUD phase loop times (drain intervals excluded): 84398.43 ms
- Sum of index drain intervals after create, update, and delete: 9347.41 ms
- Sum of persistence drain intervals after create, update, and delete indexing: 76275.18 ms
- Total elapsed through persistence adapter idle(): 170107.85 ms
- Measured request/response interval on the slower instance: 66766.04 ms
- Combined request/response throughput: 4643.08 acknowledged requests/s
- Wall run rate, including fixture and loop overhead: 3673.05 requests/s

## Lifecycle checkpoints

| Instance | CRUD phase | CRUD phase time (ms) | Index backlog at request completion | Persistence backlog at request completion | Index drain (ms) | Persistence backlog at index completion | Persistence I/O in flight at index completion | Persistence drain (ms) | Persistence backlog after drain | Storage errors |
|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | create | 28465.53 | 19280 | 46849 | 6313.22 | 76294 | 16 | 33663.47 | 0 | 0 |
| 1 | update | 28914.19 | 19280 | 32465 | 1858.01 | 52820 | 16 | 37175.11 | 0 | 0 |
| 1 | delete | 6765.94 | 1928 | 5000 | 956.02 | 7932 | 16 | 2547.08 | 0 | 0 |
| 2 | create | 28369.65 | 19280 | 46849 | 6198.71 | 76294 | 16 | 34157.14 | 0 | 0 |
| 2 | update | 29433.09 | 19280 | 32464 | 2489.62 | 52697 | 5 | 40375.86 | 0 | 0 |
| 2 | delete | 6310.65 | 1928 | 5000 | 659.09 | 7932 | 16 | 1742.18 | 0 | 0 |

## Local persistence I/O at index completion

### Instance 1

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 0.83 | 0.83 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 18.18 | 5.88 | 0 |
| write.config | 1 | 1 | 0 | 1 | 0 | 0 | 2811.51 | 2811.51 | 453 |
| write.branch | 28039 | 28039 | 0 | 28039 | 0 | 0 | 1017019.82 | 8583.77 | 50425417 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 17.48 | 5.42 | 0 |
| write.leaf | 100003 | 100003 | 0 | 100003 | 0 | 0 | 878598.28 | 439.22 | 52334933 |
| delete.branch | 1640 | 1624 | 16 | 1624 | 0 | 0 | 173940.54 | 3374.31 | 0 |

### Instance 2

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 1.37 | 1.37 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 17.21 | 6.53 | 0 |
| write.config | 1 | 1 | 0 | 1 | 0 | 0 | 2530.47 | 2530.47 | 453 |
| write.branch | 28039 | 28039 | 0 | 28039 | 0 | 0 | 1016520.19 | 8427.75 | 50425234 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 11.66 | 5.52 | 0 |
| write.leaf | 100003 | 100003 | 0 | 100003 | 0 | 0 | 918575.92 | 761.79 | 52334933 |
| delete.branch | 1640 | 1624 | 16 | 1624 | 0 | 0 | 168034.18 | 2816.82 | 0 |

## Local persistence I/O after drain

### Instance 1

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 0.83 | 0.83 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 18.18 | 5.88 | 0 |
| write.config | 1 | 1 | 0 | 1 | 0 | 0 | 2811.51 | 2811.51 | 453 |
| write.branch | 28511 | 28511 | 0 | 28511 | 0 | 0 | 1021056.19 | 8583.77 | 51982313 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 17.48 | 5.42 | 0 |
| write.leaf | 100003 | 100003 | 0 | 100003 | 0 | 0 | 878598.28 | 439.22 | 52334933 |
| delete.branch | 4084 | 4084 | 0 | 4084 | 0 | 0 | 184979.70 | 3374.31 | 0 |
| delete.leaf | 5000 | 5000 | 0 | 5000 | 0 | 0 | 11182.78 | 87.44 | 0 |

### Instance 2

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 1.37 | 1.37 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 17.21 | 6.53 | 0 |
| write.config | 1 | 1 | 0 | 1 | 0 | 0 | 2530.47 | 2530.47 | 453 |
| write.branch | 28511 | 28511 | 0 | 28511 | 0 | 0 | 1021730.20 | 8427.75 | 51982130 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 11.66 | 5.52 | 0 |
| write.leaf | 100003 | 100003 | 0 | 100003 | 0 | 0 | 918575.92 | 761.79 | 52334933 |
| delete.branch | 4084 | 4084 | 0 | 4084 | 0 | 0 | 172165.10 | 2816.82 | 0 |
| delete.leaf | 5000 | 5000 | 0 | 5000 | 0 | 0 | 6986.98 | 22.75 | 0 |


DB-to-persistence adapter operation returns at the end of CRUD (mutation returns are admission acknowledgements, not completed storage writes):

### Instance 1

| Persistence API operation | Calls | Returned | Failed | Return time (ms) | Max call (ms) |
|---|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 1 | 2.29 | 2.285 |
| write.config | 1 | 1 | 0 | 0.33 | 0.333 |
| read.branch | 4 | 4 | 4 | 18.64 | 5.973 |
| write.leaf | 100003 | 100003 | 0 | 3101.85 | 37.464 |
| write.branch | 42173 | 42173 | 0 | 727.50 | 36.285 |
| delete.branch | 4084 | 4084 | 0 | 91.32 | 4.096 |
| delete.leaf | 5000 | 5000 | 0 | 180.76 | 5.651 |

### Instance 2

| Persistence API operation | Calls | Returned | Failed | Return time (ms) | Max call (ms) |
|---|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 1 | 2.89 | 2.893 |
| write.config | 1 | 1 | 0 | 0.43 | 0.435 |
| read.branch | 4 | 4 | 4 | 17.66 | 6.631 |
| write.leaf | 100003 | 100003 | 0 | 3323.08 | 34.094 |
| write.branch | 42168 | 42168 | 0 | 710.66 | 12.126 |
| delete.branch | 4084 | 4084 | 0 | 81.59 | 6.108 |
| delete.leaf | 5000 | 5000 | 0 | 159.36 | 10.443 |

## Per-instance combined throughput

| Instance | Organization | Requests | Elapsed (ms) | Throughput (ops/s) |
|---:|---|---:|---:|---:|
| 1 | 01a22f4b24927248847825cdabbfcb2e | 155000 | 84035.08 | 1844.47 |
| 2 | 01a22f4b249277ae9a7a675d0886b794 | 155000 | 84398.43 | 1836.53 |

## Pooled operation results

| CRUD | Acknowledged | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min (ms) | Max (ms) | Request/response throughput (ops/s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 100000 | 0.370 | 0.315 | 0.400 | 1.969 | 0.202 | 45.383 | 5407.34 |
| read | 100000 | 0.391 | 0.230 | 2.311 | 2.473 | 0.145 | 19.471 | 5070.16 |
| update | 100000 | 0.511 | 0.293 | 2.396 | 3.071 | 0.186 | 35.384 | 3885.42 |
| delete | 10000 | 0.604 | 0.259 | 2.457 | 6.468 | 0.156 | 13.503 | 3102.27 |

Latency quantiles use a bounded uniform reservoir of at most 2048 samples per CRUD per instance; they are approximate. Counts, mean, min, and max are accumulated online. The collector retains no response objects and no full timing history.
This fixture drains index and persistence after create, update, and delete phases so each final leaf state reaches its assigned storage before the next mutation phase. Individual CRUD latency excludes fixture construction. Filesystem I/O comes from its optional onIO observer. Persistence adapter idle waits for adapter work, not a remote durability confirmation.