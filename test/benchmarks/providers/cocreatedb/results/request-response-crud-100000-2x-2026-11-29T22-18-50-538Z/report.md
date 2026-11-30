# Local DB CRUD request/response benchmark

Status: passed. Dataset: 100,000 records across 2 independent DB instances (50,000 records per organization). Each instance performed 50,000 creates, reads, updates, and deletes.
Each process initialized its own standalone DB. There are no primary/worker roles and no IPC in the measured request path. Persistence was disabled.
Each individual local `db.send()` CRUD request was timed. Create fixture construction was outside its timing interval.

- Total acknowledged CRUD requests: 400,000
- Concurrent elapsed time: 16577.84 ms
- Combined CRUD throughput: 24128.59 acknowledged requests/s

## Per-instance combined throughput

| Instance | Organization | Requests | Elapsed (ms) | Throughput (ops/s) |
|---:|---|---:|---:|---:|
| 1 | 000000000000000000000001 | 200000 | 16558.38 | 12078.48 |
| 2 | 000000000000000000000002 | 200000 | 16577.84 | 12064.29 |

## Pooled request/response results

| CRUD | Acknowledged | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min (ms) | Max (ms) | Throughput (ops/s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 100000 | 0.134 | 0.082 | 0.132 | 2.125 | 0.045 | 33.265 | 7454.28 |
| read | 100000 | 0.043 | 0.030 | 0.053 | 0.077 | 0.015 | 12.225 | 23425.65 |
| update | 100000 | 0.085 | 0.061 | 0.100 | 0.397 | 0.032 | 8.415 | 11815.42 |
| delete | 100000 | 0.046 | 0.037 | 0.059 | 0.079 | 0.019 | 8.564 | 21701.04 |

The combined throughput is total acknowledged CRUD calls divided by concurrent wall time. Per-operation throughput is based on the sum of that operation’s request/response durations. Raw individual latency samples are in `instance-1.json` and `instance-2.json`.