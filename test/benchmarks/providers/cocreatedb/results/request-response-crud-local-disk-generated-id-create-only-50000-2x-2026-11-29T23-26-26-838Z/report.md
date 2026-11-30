# Local DB CRUD request/response benchmark

Status: passed. Dataset: 50,000 records across 2 independent DB instances (25,000 records per organization). Operations: create. Identity mode: DB-generated UUID and _id; fixture supplied neither.
Each process initialized its own standalone DB. There are no primary/worker roles and no IPC in the measured request path. Persistence: local-disk via local Disk adapter at `/home/ubuntu/.cocreate/db/benchmarks/CoCreateDB/request-response-crud-50000-2x-2026-11-29T23-26-26-838Z`.
Each individual local `db.send()` CRUD request was timed. Create fixture construction was outside its timing interval.

- Total acknowledged CRUD requests: 50,000
- Concurrent wall elapsed time: 9733.24 ms
- Measured request/response interval on the slower instance: 4177.37 ms
- Combined request/response throughput: 11969.25 acknowledged requests/s
- Wall run rate, including fixture and loop overhead: 5137.03 requests/s

## Queue snapshot after CRUD

| Instance | Pending index items | Pending persistence items |
|---:|---:|---:|
| 1 | 9640 | 23381 |
| 2 | 9640 | 23378 |

Adapter operation counts and awaited durations at the end of CRUD:

### Instance 1

| Disk operation | Calls | Total awaited/admission time (ms) | Max call (ms) | Failures |
|---|---:|---:|---:|---:|
| read.config | 1 | 2.38 | 2.385 | 1 |
| write.config | 4 | 0.87 | 0.351 | 0 |
| read.branch | 4 | 16.16 | 6.662 | 4 |
| write.leaf | 15363 | 544.21 | 27.287 | 0 |
| write.branch | 11063 | 264.30 | 39.361 | 0 |

### Instance 2

| Disk operation | Calls | Total awaited/admission time (ms) | Max call (ms) | Failures |
|---|---:|---:|---:|---:|
| read.config | 1 | 1.72 | 1.718 | 1 |
| write.config | 4 | 1.03 | 0.625 | 0 |
| read.branch | 4 | 18.47 | 6.841 | 4 |
| write.leaf | 15363 | 573.74 | 30.288 | 0 |
| write.branch | 11063 | 163.62 | 3.832 | 0 |

## Per-instance combined throughput

| Instance | Organization | Requests | Elapsed (ms) | Throughput (ops/s) |
|---:|---|---:|---:|---:|
| 1 | 000000000000000000000001 | 25000 | 9733.24 | 2568.52 |
| 2 | 000000000000000000000002 | 25000 | 9572.57 | 2611.63 |

## Pooled operation results

| CRUD | Acknowledged | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min (ms) | Max (ms) | Request/response throughput (ops/s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 50000 | 0.167 | 0.113 | 0.173 | 1.399 | 0.067 | 41.714 | 11969.25 |

Latency quantiles use a bounded uniform reservoir of at most 2048 samples per CRUD per instance; they are approximate. Counts, mean, min, and max are accumulated online. The collector retains no response objects and no full timing history.
Combined request/response throughput is total acknowledged CRUD requests divided by the slower instance's accumulated request/response interval. Wall run rate uses concurrent wall elapsed time and includes fixture and loop overhead. Per-CRUD request/response throughput uses the accumulated durations for that operation. Queue values are sampled immediately after the final CRUD response; the benchmark does not wait for persistence to drain.