# Local DB CRUD request/response benchmark

Status: passed. Dataset: 100,000 records across 2 independent DB instances (50,000 records per organization). Operations: create. Identity mode: DB-generated UUID and _id; fixture supplied neither.
Each process initialized its own standalone DB. There are no primary/worker roles and no IPC in the measured request path. Persistence: disabled.
Each individual local `db.send()` CRUD request was timed. Create fixture construction was outside its timing interval.

- Total acknowledged CRUD requests: 100,000
- Concurrent wall elapsed time: 15479.45 ms
- Measured request/response interval on the slower instance: 7315.36 ms
- Combined request/response throughput: 13669.87 acknowledged requests/s
- Wall run rate, including fixture and loop overhead: 6460.18 requests/s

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
| 1 | 000000000000000000000001 | 50000 | 15479.45 | 3230.09 |
| 2 | 000000000000000000000002 | 50000 | 15309.23 | 3266.00 |

## Pooled operation results

| CRUD | Acknowledged | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min (ms) | Max (ms) | Request/response throughput (ops/s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 100000 | 0.144 | 0.104 | 0.157 | 1.203 | 0.061 | 45.465 | 13669.87 |

Latency quantiles use a bounded uniform reservoir of at most 2048 samples per CRUD per instance; they are approximate. Counts, mean, min, and max are accumulated online. The collector retains no response objects and no full timing history.
Combined throughput is total acknowledged CRUD requests divided by concurrent wall time. Per-CRUD request/response throughput uses the accumulated durations for that operation. Queue values are sampled immediately after the final CRUD response; the benchmark does not wait for persistence to drain.