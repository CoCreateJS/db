# Local DB CRUD request/response benchmark

Status: passed. Dataset: 100,000 records across 2 independent DB instances (50,000 records per organization). Operations: create. Identity mode: DB-generated UUID and _id; fixture supplied neither.
Each process initialized its own standalone DB. There are no primary/worker roles and no IPC in the measured request path. Persistence: local-disk via local Disk adapter at `/home/ubuntu/.cocreate/db/benchmarks/CoCreateDB/request-response-crud-100000-2x-2026-11-30T00-00-38-217Z`.
Each individual local `db.send()` CRUD request was timed. Create fixture construction was outside its timing interval.

- Total acknowledged CRUD requests: 100,000
- Concurrent wall elapsed time: 18444.15 ms
- Measured request/response interval on the slower instance: 7634.21 ms
- Combined request/response throughput: 13098.93 acknowledged requests/s
- Wall run rate, including fixture and loop overhead: 5421.77 requests/s

## Queue snapshot after CRUD

| Instance | Pending index items | Pending persistence items |
|---:|---:|---:|
| 1 | 19280 | 46848 |
| 2 | 19280 | 46844 |

Adapter operation counts and awaited durations at the end of CRUD:

### Instance 1

| Disk operation | Calls | Total awaited/admission time (ms) | Max call (ms) | Failures |
|---|---:|---:|---:|---:|
| read.config | 1 | 1.62 | 1.618 | 1 |
| write.config | 4 | 2.56 | 1.932 | 0 |
| read.branch | 4 | 25.53 | 17.142 | 4 |
| write.leaf | 30723 | 1151.87 | 66.703 | 0 |
| write.branch | 23186 | 385.29 | 5.082 | 0 |

### Instance 2

| Disk operation | Calls | Total awaited/admission time (ms) | Max call (ms) | Failures |
|---|---:|---:|---:|---:|
| read.config | 1 | 1.60 | 1.599 | 1 |
| write.config | 4 | 0.82 | 0.364 | 0 |
| read.branch | 4 | 14.63 | 6.089 | 4 |
| write.leaf | 30723 | 992.81 | 42.253 | 0 |
| write.branch | 23186 | 368.27 | 4.084 | 0 |

## Per-instance combined throughput

| Instance | Organization | Requests | Elapsed (ms) | Throughput (ops/s) |
|---:|---|---:|---:|---:|
| 1 | 000000000000000000000001 | 50000 | 18444.15 | 2710.89 |
| 2 | 000000000000000000000002 | 50000 | 18330.57 | 2727.68 |

## Pooled operation results

| CRUD | Acknowledged | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min (ms) | Max (ms) | Request/response throughput (ops/s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 100000 | 0.151 | 0.107 | 0.155 | 0.936 | 0.064 | 61.655 | 13098.93 |

Latency quantiles use a bounded uniform reservoir of at most 2048 samples per CRUD per instance; they are approximate. Counts, mean, min, and max are accumulated online. The collector retains no response objects and no full timing history.
Combined throughput is total acknowledged CRUD requests divided by concurrent wall time. Per-CRUD request/response throughput uses the accumulated durations for that operation. Queue values are sampled immediately after the final CRUD response; the benchmark does not wait for persistence to drain.