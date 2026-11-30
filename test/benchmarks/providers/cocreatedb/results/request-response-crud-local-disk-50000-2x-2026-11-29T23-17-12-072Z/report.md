# Local DB CRUD request/response benchmark

Status: passed. Dataset: 50,000 records across 2 independent DB instances (25,000 records per organization). Each instance performed 25,000 creates, reads, updates, and deletes.
Each process initialized its own standalone DB. There are no primary/worker roles and no IPC in the measured request path. Persistence: local-disk via local Disk adapter at `/home/ubuntu/.cocreate/db/benchmarks/CoCreateDB/request-response-crud-50000-2x-2026-11-29T23-17-12-072Z`.
Each individual local `db.send()` CRUD request was timed. Create fixture construction was outside its timing interval.

- Total acknowledged CRUD requests: 200,000
- Concurrent wall elapsed time: 329811.04 ms
- Measured request/response interval on the slower instance: 323894.08 ms
- Combined request/response throughput: 617.49 acknowledged requests/s
- Wall run rate, including fixture and loop overhead: 606.41 requests/s

## Queue snapshot after CRUD

| Instance | Pending index items | Pending persistence items |
|---:|---:|---:|
| 1 | 19280 | 29626 |
| 2 | 19280 | 29631 |

Adapter operation counts and awaited durations at the end of CRUD:

### Instance 1

| Disk operation | Calls | Total awaited/admission time (ms) | Max call (ms) | Failures |
|---|---:|---:|---:|---:|
| read.config | 1 | 2.01 | 2.006 | 1 |
| write.config | 4 | 4.24 | 3.270 | 0 |
| read.branch | 4 | 22.76 | 9.872 | 4 |
| write.leaf | 50003 | 2624.13 | 13.632 | 0 |
| write.branch | 1276173 | 18119.09 | 22.609 | 0 |
| has.leaf | 100000 | 308133.70 | 110.597 | 0 |
| delete.branch | 3662 | 60.45 | 2.159 | 0 |
| delete.leaf | 5720 | 183.56 | 10.217 | 0 |

### Instance 2

| Disk operation | Calls | Total awaited/admission time (ms) | Max call (ms) | Failures |
|---|---:|---:|---:|---:|
| read.config | 1 | 4.16 | 4.162 | 1 |
| write.config | 4 | 5.50 | 4.632 | 0 |
| read.branch | 4 | 48.00 | 25.778 | 4 |
| write.leaf | 50003 | 2533.85 | 10.479 | 0 |
| write.branch | 1276173 | 17845.29 | 12.999 | 0 |
| has.leaf | 100000 | 309556.49 | 111.727 | 0 |
| delete.branch | 3662 | 53.57 | 2.810 | 0 |
| delete.leaf | 5720 | 171.14 | 8.430 | 0 |

## Per-instance combined throughput

| Instance | Organization | Requests | Elapsed (ms) | Throughput (ops/s) |
|---:|---|---:|---:|---:|
| 1 | 000000000000000000000001 | 100000 | 327792.50 | 305.07 |
| 2 | 000000000000000000000002 | 100000 | 329811.04 | 303.20 |

## Pooled operation results

| CRUD | Acknowledged | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min (ms) | Max (ms) | Request/response throughput (ops/s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 50000 | 12.660 | 12.067 | 18.410 | 25.980 | 3.694 | 185.824 | 157.58 |
| read | 50000 | 0.057 | 0.033 | 0.064 | 0.139 | 0.018 | 24.245 | 29703.87 |
| update | 50000 | 0.142 | 0.097 | 0.153 | 2.157 | 0.051 | 18.285 | 13675.87 |
| delete | 50000 | 0.057 | 0.043 | 0.068 | 0.094 | 0.023 | 19.887 | 33373.46 |

Latency quantiles use a bounded uniform reservoir of at most 2048 samples per CRUD per instance; they are approximate. Counts, mean, min, and max are accumulated online. The collector retains no response objects and no full timing history.
Combined request/response throughput is total acknowledged CRUD requests divided by the slower instance's accumulated request/response interval. Wall run rate uses concurrent wall elapsed time and includes fixture and loop overhead. Per-CRUD request/response throughput uses the accumulated durations for that operation. Queue values are sampled immediately after the final CRUD response; the benchmark does not wait for persistence to drain.