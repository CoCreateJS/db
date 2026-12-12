# Local DB CRUD request/response benchmark

Status: passed. Dataset: 100,000 records across 2 independent DB instances (50,000 records per organization). Operations: create, read, update, delete. Identity mode: DB-generated UUID and _id; fixture supplied neither.
Each process initialized its own standalone DB. There are no primary/worker roles and no IPC in the measured request path. Persistence: local-disk local persistence at instance 1: `/tmp/cocreate-db-final-contract-2026-12-11/instance-1`; instance 2: `/tmp/cocreate-db-final-contract-2026-12-11/instance-2`.
Each individual local `db.execute()` CRUD request was timed. Create fixture construction was outside its timing interval.

- Total acknowledged CRUD requests: 400,000
- Sum of CRUD phase loop times (drain intervals excluded): 35463.48 ms
- Sum of index drain intervals after create, update, and delete: 31519.79 ms
- Sum of persistence drain intervals after create, update, and delete indexing: 69557.44 ms
- Total elapsed through persistence adapter idle(): 134537.36 ms
- Measured request/response interval on the slower instance: 21950.58 ms
- Combined request/response throughput: 18222.76 acknowledged requests/s
- Wall run rate, including fixture and loop overhead: 11279.21 requests/s

## Lifecycle checkpoints

| Instance | CRUD phase | CRUD phase time (ms) | Index backlog at request completion | Persistence backlog at request completion | Index drain (ms) | Persistence backlog at index completion | Persistence I/O in flight at index completion | Persistence drain (ms) | Persistence backlog after drain | Storage errors |
|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | create | 12384.93 | 39760 | 15591 | 12732.97 | 76119 | 16 | 24093.08 | 0 | 0 |
| 1 | update | 9422.95 | 39760 | 10794 | 3713.82 | 52346 | 16 | 33356.10 | 0 | 0 |
| 1 | delete | 11206.37 | 39760 | 15893 | 15073.01 | 75998 | 16 | 9985.43 | 0 | 0 |
| 2 | create | 12568.57 | 39760 | 15604 | 12793.74 | 76119 | 16 | 25399.77 | 0 | 0 |
| 2 | update | 8382.01 | 39760 | 10794 | 3528.34 | 52526 | 16 | 34044.41 | 0 | 0 |
| 2 | delete | 9301.58 | 39760 | 15890 | 14772.25 | 75993 | 16 | 10113.27 | 0 | 0 |

## Local persistence I/O at index completion

### Instance 1

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.roots | 1 | 1 | 0 | 0 | 1 | 0 | 1.13 | 1.13 | 0 |
| read.root | 4 | 4 | 0 | 0 | 4 | 0 | 18.33 | 7.24 | 0 |
| write.roots | 1 | 1 | 0 | 1 | 0 | 0 | 25.18 | 25.18 | 443 |
| write.branch | 28188 | 28172 | 16 | 28172 | 0 | 0 | 636175.24 | 7976.03 | 50954999 |
| write.root | 6 | 6 | 0 | 6 | 0 | 0 | 11726.88 | 4519.25 | 9193 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 24.95 | 8.76 | 0 |
| write.leaf | 100003 | 100003 | 0 | 100003 | 0 | 0 | 700331.44 | 549.98 | 52334936 |
| delete.branch | 2037 | 2037 | 0 | 2037 | 0 | 0 | 344887.02 | 1738.31 | 0 |

### Instance 2

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.roots | 1 | 1 | 0 | 0 | 1 | 0 | 0.85 | 0.85 | 0 |
| read.root | 4 | 4 | 0 | 0 | 4 | 0 | 15.89 | 8.78 | 0 |
| write.roots | 1 | 1 | 0 | 1 | 0 | 0 | 27.27 | 27.27 | 443 |
| write.branch | 28186 | 28170 | 16 | 28170 | 0 | 0 | 640947.52 | 7972.59 | 50945090 |
| write.root | 6 | 6 | 0 | 6 | 0 | 0 | 11668.84 | 4431.53 | 9193 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 22.21 | 7.63 | 0 |
| write.leaf | 100003 | 100003 | 0 | 100003 | 0 | 0 | 709209.59 | 545.11 | 52334936 |
| delete.branch | 2042 | 2042 | 0 | 2042 | 0 | 0 | 316399.42 | 1180.36 | 0 |

## Local persistence I/O after drain

### Instance 1

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.roots | 1 | 1 | 0 | 0 | 1 | 0 | 1.13 | 1.13 | 0 |
| read.root | 4 | 4 | 0 | 0 | 4 | 0 | 18.33 | 7.24 | 0 |
| write.roots | 1 | 1 | 0 | 1 | 0 | 0 | 25.18 | 25.18 | 443 |
| write.branch | 28205 | 28205 | 0 | 28205 | 0 | 0 | 647130.34 | 7976.03 | 50971140 |
| write.root | 7 | 7 | 0 | 7 | 0 | 0 | 11730.14 | 4519.25 | 10913 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 24.95 | 8.76 | 0 |
| write.leaf | 100003 | 100003 | 0 | 100003 | 0 | 0 | 700331.44 | 549.98 | 52334936 |
| delete.branch | 28017 | 28017 | 0 | 28017 | 0 | 0 | 378944.46 | 1738.31 | 0 |
| delete.leaf | 50000 | 50000 | 0 | 50000 | 0 | 0 | 69687.16 | 128.70 | 0 |

### Instance 2

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.roots | 1 | 1 | 0 | 0 | 1 | 0 | 0.85 | 0.85 | 0 |
| read.root | 4 | 4 | 0 | 0 | 4 | 0 | 15.89 | 8.78 | 0 |
| write.roots | 1 | 1 | 0 | 1 | 0 | 0 | 27.27 | 27.27 | 443 |
| write.branch | 28203 | 28203 | 0 | 28203 | 0 | 0 | 645758.83 | 7972.59 | 50960964 |
| write.root | 7 | 7 | 0 | 7 | 0 | 0 | 11670.45 | 4431.53 | 10913 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 22.21 | 7.63 | 0 |
| write.leaf | 100003 | 100003 | 0 | 100003 | 0 | 0 | 709209.59 | 545.11 | 52334936 |
| delete.branch | 28017 | 28017 | 0 | 28017 | 0 | 0 | 346851.45 | 1180.36 | 0 |
| delete.leaf | 50000 | 50000 | 0 | 50000 | 0 | 0 | 74722.05 | 123.74 | 0 |


DB-to-persistence adapter operation returns at the end of CRUD (mutation returns are admission acknowledgements, not completed storage writes):

### Instance 1

| Persistence API operation | Calls | Returned | Failed | Return time (ms) | Max call (ms) |
|---|---:|---:|---:|---:|---:|
| read.roots | 1 | 1 | 1 | 2.68 | 2.684 |
| write.roots | 1 | 1 | 0 | 0.42 | 0.425 |
| read.root | 4 | 4 | 4 | 18.75 | 7.337 |
| write.leaf | 100003 | 100003 | 0 | 2261.98 | 34.229 |
| write.branch | 54169 | 54169 | 0 | 732.12 | 25.212 |
| write.root | 103 | 103 | 0 | 1.37 | 0.438 |
| delete.branch | 28017 | 28017 | 0 | 328.09 | 14.087 |
| delete.leaf | 50000 | 50000 | 0 | 945.46 | 11.862 |

### Instance 2

| Persistence API operation | Calls | Returned | Failed | Return time (ms) | Max call (ms) |
|---|---:|---:|---:|---:|---:|
| read.roots | 1 | 1 | 1 | 2.42 | 2.419 |
| write.roots | 1 | 1 | 0 | 0.47 | 0.474 |
| read.root | 4 | 4 | 4 | 16.33 | 8.877 |
| write.leaf | 100003 | 100003 | 0 | 2267.37 | 33.958 |
| write.branch | 54177 | 54177 | 0 | 699.49 | 29.518 |
| write.root | 103 | 103 | 0 | 1.36 | 0.405 |
| delete.branch | 28017 | 28017 | 0 | 393.76 | 10.109 |
| delete.leaf | 50000 | 50000 | 0 | 1088.88 | 11.866 |

## Per-instance combined throughput

| Instance | Organization | Requests | Elapsed (ms) | Throughput (ops/s) |
|---:|---|---:|---:|---:|
| 1 | 01a22f4b24927248847825cdabbfcb2e | 200000 | 35463.48 | 5639.61 |
| 2 | 01a22f4b249277ae9a7a675d0886b794 | 200000 | 33202.28 | 6023.68 |

## Per-instance CPU and memory

| Instance | CPU user + system (ms) | CPU / elapsed (%) | Start heap (MiB) | End heap (MiB) | Peak RSS (MiB) |
|---:|---:|---:|---:|---:|---:|
| 1 | 95342.30 | 70.87 | 7.69 | 223.35 | 773.66 |
| 2 | 94792.10 | 70.78 | 7.66 | 303.43 | 749.10 |

## Pooled operation results

| CRUD | Acknowledged | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min (ms) | Max (ms) | Request/response throughput (ops/s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 100000 | 0.161 | 0.098 | 0.175 | 2.216 | 0.052 | 46.994 | 12309.27 |
| read | 100000 | 0.046 | 0.022 | 0.036 | 0.100 | 0.013 | 14.988 | 40140.21 |
| update | 100000 | 0.148 | 0.089 | 0.146 | 2.230 | 0.046 | 26.502 | 12653.37 |
| delete | 100000 | 0.076 | 0.043 | 0.082 | 1.859 | 0.021 | 16.910 | 25119.78 |

Latency quantiles use a bounded uniform reservoir of at most 2048 samples per CRUD per instance; they are approximate. Counts, mean, min, and max are accumulated online. The collector retains no response objects and no full timing history.
This fixture drains index and persistence after create, update, and delete phases so each final leaf state reaches its assigned storage before the next mutation phase. Individual CRUD latency excludes fixture construction. Filesystem I/O comes from its optional onIO observer. Persistence adapter idle waits for adapter work, not a remote durability confirmation.