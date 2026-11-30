# Local DB CRUD request/response benchmark

Status: passed. Dataset: 1,000,000 records across 2 independent DB instances (500,000 records per organization). Each instance performed 500,000 creates, reads, updates, and deletes.
Each process initialized its own standalone DB. There are no primary/worker roles and no IPC in the measured request path. Persistence was disabled.
Each individual local `db.send()` CRUD request was timed. Create fixture construction was outside its timing interval.

- Total acknowledged CRUD requests: 4,000,000
- Concurrent elapsed time: 133047.25 ms
- Combined CRUD throughput: 30064.51 acknowledged requests/s

## Per-instance combined throughput

| Instance | Organization | Requests | Elapsed (ms) | Throughput (ops/s) |
|---:|---|---:|---:|---:|
| 1 | 000000000000000000000001 | 2000000 | 131073.43 | 15258.62 |
| 2 | 000000000000000000000002 | 2000000 | 133047.25 | 15032.25 |

## Pooled operation results

| CRUD | Acknowledged | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min (ms) | Max (ms) | Request/response throughput (ops/s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 1000000 | 0.099 | 0.079 | 0.108 | 0.149 | 0.045 | 106.040 | 10146.72 |
| read | 1000000 | 0.034 | 0.029 | 0.039 | 0.065 | 0.015 | 11.847 | 29567.62 |
| update | 1000000 | 0.066 | 0.057 | 0.085 | 0.147 | 0.030 | 16.006 | 15187.17 |
| delete | 1000000 | 0.044 | 0.039 | 0.061 | 0.077 | 0.019 | 43.560 | 22491.07 |

Latency quantiles use a bounded uniform reservoir of at most 2048 samples per CRUD per instance; they are approximate. Counts, mean, min, and max are accumulated online. The collector retains no response objects and no full timing history.
Combined throughput is total acknowledged CRUD requests divided by concurrent wall time. Per-CRUD request/response throughput uses the accumulated durations for that operation.