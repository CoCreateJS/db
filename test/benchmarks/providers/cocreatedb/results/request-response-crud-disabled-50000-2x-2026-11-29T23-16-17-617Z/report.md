# Local DB CRUD request/response benchmark

Status: passed. Dataset: 50,000 records across 2 independent DB instances (25,000 records per organization). Each instance performed 25,000 creates, reads, updates, and deletes.
Each process initialized its own standalone DB. There are no primary/worker roles and no IPC in the measured request path. Persistence: disabled.
Each individual local `db.send()` CRUD request was timed. Create fixture construction was outside its timing interval.

- Total acknowledged CRUD requests: 200,000
- Concurrent wall elapsed time: 19651.00 ms
- Measured request/response interval on the slower instance: 10101.81 ms
- Combined request/response throughput: 19798.44 acknowledged requests/s
- Wall run rate, including fixture and loop overhead: 10177.60 requests/s

## Queue snapshot after CRUD

| Instance | Pending index items | Pending persistence items |
|---:|---:|---:|
| 1 | 19280 | 0 |
| 2 | 19280 | 0 |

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
| 1 | 000000000000000000000001 | 100000 | 19429.00 | 5146.95 |
| 2 | 000000000000000000000002 | 100000 | 19651.00 | 5088.80 |

## Pooled operation results

| CRUD | Acknowledged | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min (ms) | Max (ms) | Request/response throughput (ops/s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 50000 | 0.169 | 0.096 | 0.165 | 2.194 | 0.055 | 29.651 | 11752.26 |
| read | 50000 | 0.054 | 0.031 | 0.052 | 0.078 | 0.015 | 41.538 | 36405.46 |
| update | 50000 | 0.130 | 0.092 | 0.142 | 2.160 | 0.049 | 11.938 | 15327.15 |
| delete | 50000 | 0.050 | 0.037 | 0.060 | 0.123 | 0.019 | 9.123 | 39999.81 |

Latency quantiles use a bounded uniform reservoir of at most 2048 samples per CRUD per instance; they are approximate. Counts, mean, min, and max are accumulated online. The collector retains no response objects and no full timing history.
Combined request/response throughput is total acknowledged CRUD requests divided by the slower instance's accumulated request/response interval. Wall run rate uses concurrent wall elapsed time and includes fixture and loop overhead. Per-CRUD request/response throughput uses the accumulated durations for that operation. Queue values are sampled immediately after the final CRUD response; the benchmark does not wait for persistence to drain.