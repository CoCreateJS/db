# Local DB CRUD request/response benchmark

Status: passed. Dataset: 50,000 records across 2 independent DB instances (25,000 records per organization). Operations: create. Identity mode: DB-generated UUID and _id; fixture supplied neither.
Each process initialized its own standalone DB. There are no primary/worker roles and no IPC in the measured request path. Persistence: NFS via local Disk adapter at `/mnt/efs/db/CoCreateDB/benchmarks/request-response-crud-50000-2x-2026-11-29T23-33-08-616Z`.
Each individual local `db.send()` CRUD request was timed. Create fixture construction was outside its timing interval.

- Total acknowledged CRUD requests: 50,000
- Concurrent wall elapsed time: 9766.31 ms
- Measured request/response interval on the slower instance: 4203.96 ms
- Combined request/response throughput: 11893.54 acknowledged requests/s
- Wall run rate, including fixture and loop overhead: 5119.64 requests/s

## Queue snapshot after CRUD

| Instance | Pending index items | Pending persistence items |
|---:|---:|---:|
| 1 | 9640 | 23383 |
| 2 | 9640 | 23378 |

Adapter operation counts and awaited durations at the end of CRUD:

### Instance 1

| Disk operation | Calls | Total awaited/admission time (ms) | Max call (ms) | Failures |
|---|---:|---:|---:|---:|
| read.config | 1 | 3.33 | 3.334 | 1 |
| write.config | 4 | 1.31 | 0.704 | 0 |
| read.branch | 4 | 27.26 | 11.616 | 4 |
| write.leaf | 15363 | 615.93 | 38.895 | 0 |
| write.branch | 11063 | 156.47 | 4.113 | 0 |

### Instance 2

| Disk operation | Calls | Total awaited/admission time (ms) | Max call (ms) | Failures |
|---|---:|---:|---:|---:|
| read.config | 1 | 4.28 | 4.279 | 1 |
| write.config | 4 | 0.74 | 0.381 | 0 |
| read.branch | 4 | 31.19 | 14.802 | 4 |
| write.leaf | 15363 | 580.22 | 28.547 | 0 |
| write.branch | 11063 | 170.80 | 5.034 | 0 |

## Per-instance combined throughput

| Instance | Organization | Requests | Elapsed (ms) | Throughput (ops/s) |
|---:|---|---:|---:|---:|
| 1 | 000000000000000000000001 | 25000 | 9541.60 | 2620.11 |
| 2 | 000000000000000000000002 | 25000 | 9766.31 | 2559.82 |

## Pooled operation results

| CRUD | Acknowledged | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min (ms) | Max (ms) | Request/response throughput (ops/s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 50000 | 0.167 | 0.112 | 0.171 | 2.155 | 0.066 | 53.392 | 11893.54 |

Latency quantiles use a bounded uniform reservoir of at most 2048 samples per CRUD per instance; they are approximate. Counts, mean, min, and max are accumulated online. The collector retains no response objects and no full timing history.
Combined throughput is total acknowledged CRUD requests divided by concurrent wall time. Per-CRUD request/response throughput uses the accumulated durations for that operation. Queue values are sampled immediately after the final CRUD response; the benchmark does not wait for persistence to drain.