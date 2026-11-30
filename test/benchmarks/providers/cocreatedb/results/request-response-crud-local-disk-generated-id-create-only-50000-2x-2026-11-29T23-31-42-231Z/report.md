# Local DB CRUD request/response benchmark

Status: passed. Dataset: 50,000 records across 2 independent DB instances (25,000 records per organization). Operations: create. Identity mode: DB-generated UUID and _id; fixture supplied neither.
Each process initialized its own standalone DB. There are no primary/worker roles and no IPC in the measured request path. Persistence: local-disk via local Disk adapter at `/home/ubuntu/.cocreate/db/benchmarks/CoCreateDB/request-response-crud-50000-2x-2026-11-29T23-31-42-231Z`.
Each individual local `db.send()` CRUD request was timed. Create fixture construction was outside its timing interval.

- Total acknowledged CRUD requests: 50,000
- Concurrent wall elapsed time: 10031.09 ms
- Measured request/response interval on the slower instance: 4454.76 ms
- Combined request/response throughput: 11223.96 acknowledged requests/s
- Wall run rate, including fixture and loop overhead: 4984.50 requests/s

## Queue snapshot after CRUD

| Instance | Pending index items | Pending persistence items |
|---:|---:|---:|
| 1 | 9640 | 23375 |
| 2 | 9640 | 23378 |

Adapter operation counts and awaited durations at the end of CRUD:

### Instance 1

| Disk operation | Calls | Total awaited/admission time (ms) | Max call (ms) | Failures |
|---|---:|---:|---:|---:|
| read.config | 1 | 1.90 | 1.897 | 1 |
| write.config | 4 | 1.67 | 1.015 | 0 |
| read.branch | 4 | 19.42 | 6.789 | 4 |
| write.leaf | 15363 | 583.57 | 28.257 | 0 |
| write.branch | 11063 | 171.65 | 3.190 | 0 |

### Instance 2

| Disk operation | Calls | Total awaited/admission time (ms) | Max call (ms) | Failures |
|---|---:|---:|---:|---:|
| read.config | 1 | 1.62 | 1.617 | 1 |
| write.config | 4 | 0.67 | 0.355 | 0 |
| read.branch | 4 | 14.96 | 6.020 | 4 |
| write.leaf | 15363 | 631.60 | 36.762 | 0 |
| write.branch | 11063 | 196.01 | 8.415 | 0 |

## Per-instance combined throughput

| Instance | Organization | Requests | Elapsed (ms) | Throughput (ops/s) |
|---:|---|---:|---:|---:|
| 1 | 000000000000000000000001 | 25000 | 9839.84 | 2540.69 |
| 2 | 000000000000000000000002 | 25000 | 10031.09 | 2492.25 |

## Pooled operation results

| CRUD | Acknowledged | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min (ms) | Max (ms) | Request/response throughput (ops/s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 50000 | 0.175 | 0.111 | 0.174 | 2.174 | 0.066 | 43.844 | 11223.96 |

Latency quantiles use a bounded uniform reservoir of at most 2048 samples per CRUD per instance; they are approximate. Counts, mean, min, and max are accumulated online. The collector retains no response objects and no full timing history.
Combined throughput is total acknowledged CRUD requests divided by concurrent wall time. Per-CRUD request/response throughput uses the accumulated durations for that operation. Queue values are sampled immediately after the final CRUD response; the benchmark does not wait for persistence to drain.