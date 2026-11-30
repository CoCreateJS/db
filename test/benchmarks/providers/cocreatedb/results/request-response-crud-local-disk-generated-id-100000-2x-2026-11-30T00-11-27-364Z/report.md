# Local DB CRUD request/response benchmark

Status: passed. Dataset: 100,000 records across 2 independent DB instances (50,000 records per organization). Operations: create, read, update, delete. Identity mode: DB-generated UUID and _id; fixture supplied neither.
Each process initialized its own standalone DB. There are no primary/worker roles and no IPC in the measured request path. Persistence: local-disk via local Disk adapter at `/home/ubuntu/.cocreate/db/benchmarks/CoCreateDB/request-response-crud-100000-2x-2026-11-30T00-11-27-364Z`.
Each individual local `db.send()` CRUD request was timed. Create fixture construction was outside its timing interval.

- Total acknowledged CRUD requests: 400,000
- Concurrent wall elapsed time: 44622.26 ms
- Measured request/response interval on the slower instance: 19025.19 ms
- Combined request/response throughput: 21024.76 acknowledged requests/s
- Wall run rate, including fixture and loop overhead: 8964.14 requests/s

## Queue snapshot after CRUD

| Instance | Pending index items | Pending persistence items |
|---:|---:|---:|
| 1 | 38560 | 77880 |
| 2 | 38560 | 77882 |

Adapter operation counts and awaited durations at the end of CRUD:

### Instance 1

| Disk operation | Calls | Total awaited/admission time (ms) | Max call (ms) | Failures |
|---|---:|---:|---:|---:|
| read.config | 1 | 1.67 | 1.672 | 1 |
| write.config | 4 | 0.97 | 0.397 | 0 |
| read.branch | 4 | 15.72 | 6.129 | 4 |
| write.leaf | 100003 | 3210.72 | 43.275 | 0 |
| write.branch | 44130 | 761.28 | 21.780 | 0 |
| delete.branch | 7492 | 151.20 | 4.104 | 0 |
| delete.leaf | 11440 | 331.93 | 8.557 | 0 |

### Instance 2

| Disk operation | Calls | Total awaited/admission time (ms) | Max call (ms) | Failures |
|---|---:|---:|---:|---:|
| read.config | 1 | 1.71 | 1.714 | 1 |
| write.config | 4 | 5.32 | 2.536 | 0 |
| read.branch | 4 | 28.15 | 12.254 | 4 |
| write.leaf | 100003 | 3306.06 | 47.599 | 0 |
| write.branch | 44136 | 824.96 | 22.117 | 0 |
| delete.branch | 7492 | 165.47 | 4.230 | 0 |
| delete.leaf | 11440 | 320.95 | 6.009 | 0 |

## Per-instance combined throughput

| Instance | Organization | Requests | Elapsed (ms) | Throughput (ops/s) |
|---:|---|---:|---:|---:|
| 1 | 000000000000000000000001 | 200000 | 44450.95 | 4499.34 |
| 2 | 000000000000000000000002 | 200000 | 44622.26 | 4482.07 |

## Pooled operation results

| CRUD | Acknowledged | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min (ms) | Max (ms) | Request/response throughput (ops/s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 100000 | 0.152 | 0.107 | 0.153 | 1.153 | 0.062 | 57.809 | 13113.60 |
| read | 100000 | 0.043 | 0.030 | 0.048 | 0.074 | 0.015 | 46.002 | 46114.23 |
| update | 100000 | 0.130 | 0.100 | 0.144 | 0.863 | 0.056 | 24.302 | 15047.48 |
| delete | 100000 | 0.054 | 0.040 | 0.065 | 0.098 | 0.021 | 17.629 | 37188.02 |

Latency quantiles use a bounded uniform reservoir of at most 2048 samples per CRUD per instance; they are approximate. Counts, mean, min, and max are accumulated online. The collector retains no response objects and no full timing history.
Wall throughput is total acknowledged CRUD requests divided by concurrent wall elapsed time. Request/response throughput uses the slower instance’s accumulated request duration. Queue values are sampled immediately after the final CRUD response; the benchmark does not explicitly wait for persistence to drain.
