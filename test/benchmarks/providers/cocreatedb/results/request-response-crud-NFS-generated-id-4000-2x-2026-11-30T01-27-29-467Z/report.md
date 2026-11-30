# Local DB CRUD request/response benchmark

Status: passed. Dataset: 4,000 records across 2 independent DB instances (2,000 records per organization). Operations: create, read, update, delete. Identity mode: DB-generated UUID and _id; fixture supplied neither.
Each process initialized its own standalone DB. There are no primary/worker roles and no IPC in the measured request path. Persistence: NFS via local Disk adapter at instance 1: `/mnt/efs/db/CoCreateDB/benchmarks/mixed-crud-2k-per-org-2026-11-30/org-1`; instance 2: `/home/ubuntu/Dev/CoCreateJS/modules/db/efs/CoCreateDB/benchmarks/mixed-crud-2k-per-org-2026-11-30/org-2`.
Each individual local `db.send()` CRUD request was timed. Create fixture construction was outside its timing interval.

- Total acknowledged CRUD requests: 16,000
- Concurrent wall elapsed time: 1190.42 ms
- Measured request/response interval on the slower instance: 1099.37 ms
- Combined request/response throughput: 14553.78 acknowledged requests/s
- Wall run rate, including fixture and loop overhead: 13440.64 requests/s

## Queue snapshot after CRUD

| Instance | Pending index items | Pending persistence items |
|---:|---:|---:|
| 1 | 2000 | 15 |
| 2 | 2000 | 15 |

Adapter operation counts and awaited durations at the end of CRUD:

### Instance 1

| Disk operation | Calls | Total awaited/admission time (ms) | Max call (ms) | Failures |
|---|---:|---:|---:|---:|
| read.config | 1 | 3.52 | 3.516 | 1 |
| write.config | 4 | 1.58 | 0.999 | 0 |
| read.branch | 4 | 41.13 | 17.775 | 4 |
| write.leaf | 3 | 0.59 | 0.301 | 0 |
| write.branch | 11 | 0.47 | 0.077 | 0 |

### Instance 2

| Disk operation | Calls | Total awaited/admission time (ms) | Max call (ms) | Failures |
|---|---:|---:|---:|---:|
| read.config | 1 | 5.95 | 5.953 | 1 |
| write.config | 4 | 5.09 | 4.412 | 0 |
| read.branch | 4 | 113.44 | 69.531 | 4 |
| write.leaf | 3 | 0.59 | 0.287 | 0 |
| write.branch | 11 | 0.84 | 0.461 | 0 |

## Per-instance combined throughput

| Instance | Organization | Requests | Elapsed (ms) | Throughput (ops/s) |
|---:|---|---:|---:|---:|
| 1 | 000000000000000000000001 | 8000 | 1122.59 | 7126.40 |
| 2 | 000000000000000000000002 | 8000 | 1190.42 | 6720.32 |

## Pooled operation results

| CRUD | Acknowledged | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min (ms) | Max (ms) | Request/response throughput (ops/s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 4000 | 0.251 | 0.135 | 0.259 | 2.243 | 0.085 | 144.171 | 7269.02 |
| read | 4000 | 0.066 | 0.044 | 0.077 | 0.411 | 0.021 | 5.920 | 28741.28 |
| update | 4000 | 0.131 | 0.093 | 0.156 | 1.165 | 0.057 | 4.650 | 14981.97 |
| delete | 4000 | 0.085 | 0.049 | 0.083 | 2.098 | 0.029 | 5.244 | 21428.03 |

Latency quantiles use a bounded uniform reservoir of at most 2048 samples per CRUD per instance; they are approximate. Counts, mean, min, and max are accumulated online. The collector retains no response objects and no full timing history.
Wall throughput is total acknowledged CRUD requests divided by concurrent wall elapsed time. Request/response throughput uses the slower instance’s accumulated request duration. Queue values are sampled immediately after the final CRUD response; the benchmark does not explicitly wait for persistence to drain.