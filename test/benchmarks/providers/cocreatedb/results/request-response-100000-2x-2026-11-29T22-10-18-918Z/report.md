# Local DB request/response benchmark

Status: passed. Total creates: 100,000 across 2 independent DB instances (50,000 per organization).
Each instance initialized its own standalone DB. There are no primary/worker roles and no IPC in the measured request path. Persistence was disabled.
Each individual `db.send({ method: "object.create" })` call was timed locally; fixture construction was outside the timing interval.

- Concurrent elapsed time: 7836.98 ms
- Aggregate acknowledged throughput: 12760.01 creates/s
- Pooled latency: mean 0.143 ms; p50 0.081 ms; p95 0.139 ms; p99 2.149 ms; min 0.046 ms; max 139.594 ms

## Per-instance results

| Instance | Organization | Creates | Elapsed (ms) | Throughput (creates/s) | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) |
|---:|---|---:|---:|---:|---:|---:|---:|
| 1 | 000000000000000000000001 | 50000 | 7832.81 | 6383.39 | 0.144 | 0.081 | 0.138 | 2.151 |
| 2 | 000000000000000000000002 | 50000 | 7836.98 | 6379.99 | 0.142 | 0.081 | 0.139 | 2.147 |

Raw individual latency samples are retained in `instance-1.json` and `instance-2.json`.