# Local DB CRUD request/response benchmark

Status: passed. Dataset: 100,000 records across 2 independent DB instances (50,000 records per organization). Operations: create, read, update, delete. Identity mode: DB-generated UUID and _id; fixture supplied neither.
Each process initialized its own standalone DB. There are no primary/worker roles and no IPC in the measured request path. Persistence: disabled.
Each individual local `db.send()` CRUD request was timed. Create fixture construction was outside its timing interval.

- Total acknowledged CRUD requests: 400,000
- Concurrent wall elapsed time: 36571.50 ms
- Measured request/response interval on the slower instance: 17729.54 ms
- Combined request/response throughput: 22561.22 acknowledged requests/s
- Wall run rate, including fixture and loop overhead: 10937.48 requests/s

## Queue snapshot after CRUD

| Instance | Pending index items | Pending persistence items |
|---:|---:|---:|
| 1 | 38560 | 0 |
| 2 | 38560 | 0 |

Adapter operation counts and awaited durations at the end of CRUD:

### Instance 1

| Disk operation | Calls | Total awaited/admission time (ms) | Max call (ms) | Failures |
|---|---:|---:|---:|---:|

### Instance 2

| Disk operation | Calls | Total awaited/admission time (ms) | Max call (ms) | Failures |
|---|---:|---:|---:|---:|

## Per-instance combined throughput

| Instance | Organization | Requests | Elapsed (ms) | Throughput (ops/s) |
|---:|---|---:|---:|---:|
| 1 | 000000000000000000000001 | 200000 | 36571.50 | 5468.74 |
| 2 | 000000000000000000000002 | 200000 | 36508.58 | 5478.16 |

## Pooled operation results

| CRUD | Acknowledged | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min (ms) | Max (ms) | Request/response throughput (ops/s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 100000 | 0.138 | 0.103 | 0.156 | 1.159 | 0.062 | 50.241 | 14481.95 |
| read | 100000 | 0.040 | 0.029 | 0.046 | 0.065 | 0.015 | 46.010 | 48574.57 |
| update | 100000 | 0.127 | 0.099 | 0.142 | 0.292 | 0.064 | 16.601 | 15612.27 |
| delete | 100000 | 0.049 | 0.040 | 0.066 | 0.111 | 0.020 | 14.515 | 40064.93 |

Latency quantiles use a bounded uniform reservoir of at most 2048 samples per CRUD per instance; they are approximate. Counts, mean, min, and max are accumulated online. The collector retains no response objects and no full timing history.
Wall throughput is total acknowledged CRUD requests divided by concurrent wall elapsed time. Request/response throughput uses the slower instance’s accumulated request duration. Queue values are sampled immediately after the final CRUD response; the benchmark does not explicitly wait for persistence to drain.
