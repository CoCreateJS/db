# Local DB CRUD request/response benchmark

Status: passed. Dataset: 4,000 records across 2 independent DB instances (2,000 records per organization). Operations: create, read, update, delete. Identity mode: DB-generated UUID and _id; fixture supplied neither.
Each process initialized its own standalone DB. There are no primary/worker roles and no IPC in the measured request path. Persistence: NFS via Disk adapter at instance 1: `/mnt/efs/db/CoCreateDB/benchmarks/request-response-nfs-4000-2x-2026-11-30-rerun2/org-1`; instance 2: `/home/ubuntu/Dev/CoCreateJS/modules/db/efs/CoCreateDB/benchmarks/request-response-nfs-4000-2x-2026-11-30-rerun2/org-2`.
Each individual local `db.send()` CRUD request was timed. Create fixture construction was outside its timing interval.

- Total acknowledged CRUD requests: 16,000
- Concurrent wall time through CRUD responses: 1157.09 ms
- Index drain after CRUD: 201.82 ms
- Disk drain after index completion: 1066.55 ms
- Total elapsed through Disk.idle(): 2441.73 ms
- Measured request/response interval on the slower instance: 1064.59 ms
- Combined request/response throughput: 15029.25 acknowledged requests/s
- Wall run rate, including fixture and loop overhead: 13827.83 requests/s

## Lifecycle checkpoints

| Instance | CRUD time (ms) | Index backlog after CRUD | Index drain (ms) | Persistence backlog at index end | Disk queue groups at index end | Disk drain (ms) | Disk errors after drain |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 1105.98 | 2000 | 179.71 | 2014 | 5 | 1049.90 | 0 |
| 2 | 1157.09 | 2000 | 201.82 | 2015 | 5 | 1066.55 | 0 |

## Disk adapter I/O at index completion

### Instance 1

| File operation | Started | Completed | In flight | Successful | ENOENT | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 2.74 | 2.74 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 35.35 | 11.43 | 0 |
| write.config | 2 | 1 | 1 | 1 | 0 | 0 | 1277.41 | 1277.41 | 220 |
| write.branch | 11 | 1 | 10 | 1 | 0 | 0 | 1262.12 | 1262.12 | 367 |

### Instance 2

| File operation | Started | Completed | In flight | Successful | ENOENT | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 5.39 | 5.39 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 26.21 | 12.18 | 0 |
| write.config | 1 | 0 | 1 | 0 | 0 | 0 | 0.00 | 0.00 | 0 |
| write.branch | 11 | 0 | 11 | 0 | 0 | 0 | 0.00 | 0.00 | 0 |

## Disk adapter I/O after drain

### Instance 1

| File operation | Started | Completed | In flight | Successful | ENOENT | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 2.74 | 2.74 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 35.35 | 11.43 | 0 |
| write.config | 2 | 2 | 0 | 2 | 0 | 0 | 1346.02 | 1277.41 | 733 |
| write.branch | 11 | 11 | 0 | 11 | 0 | 0 | 14396.84 | 1329.33 | 3645 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 17.60 | 5.92 | 0 |
| delete.leaf | 2000 | 2000 | 0 | 2000 | 0 | 0 | 1921.79 | 6.30 | 0 |
| write.leaf | 3 | 3 | 0 | 3 | 0 | 0 | 76.47 | 27.75 | 345 |

### Instance 2

| File operation | Started | Completed | In flight | Successful | ENOENT | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 5.39 | 5.39 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 26.21 | 12.18 | 0 |
| write.config | 2 | 2 | 0 | 2 | 0 | 0 | 1505.37 | 1393.22 | 733 |
| write.branch | 11 | 11 | 0 | 11 | 0 | 0 | 16085.08 | 1522.81 | 3645 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 29.42 | 12.56 | 0 |
| write.leaf | 3 | 3 | 0 | 3 | 0 | 0 | 221.95 | 84.85 | 345 |
| delete.leaf | 2000 | 2000 | 0 | 2000 | 0 | 0 | 1613.97 | 4.99 | 0 |


DB-to-Disk adapter operation returns at the end of CRUD (mutation returns are admission acknowledgements, not physical writes):

### Instance 1

| Disk API operation | Calls | Returned | Failed | Return time (ms) | Max call (ms) |
|---|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 1 | 3.82 | 3.817 |
| write.config | 4 | 4 | 0 | 3.06 | 2.153 |
| read.branch | 4 | 4 | 4 | 37.40 | 11.938 |
| write.leaf | 3 | 3 | 0 | 1.28 | 0.968 |
| write.branch | 11 | 11 | 0 | 0.71 | 0.254 |
| delete.leaf | 2000 | 2000 | 0 | 84.79 | 5.896 |

### Instance 2

| Disk API operation | Calls | Returned | Failed | Return time (ms) | Max call (ms) |
|---|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 1 | 6.77 | 6.775 |
| write.config | 4 | 4 | 0 | 0.70 | 0.353 |
| read.branch | 4 | 4 | 4 | 26.71 | 12.272 |
| write.leaf | 3 | 3 | 0 | 0.66 | 0.351 |
| write.branch | 11 | 11 | 0 | 0.55 | 0.104 |
| delete.leaf | 2000 | 2000 | 0 | 101.63 | 10.188 |

## Per-instance combined throughput

| Instance | Organization | Requests | Elapsed (ms) | Throughput (ops/s) |
|---:|---|---:|---:|---:|
| 1 | 000000000000000000000001 | 8000 | 1105.98 | 7233.41 |
| 2 | 000000000000000000000002 | 8000 | 1157.09 | 6913.91 |

## Pooled operation results

| CRUD | Acknowledged | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min (ms) | Max (ms) | Request/response throughput (ops/s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 4000 | 0.225 | 0.139 | 0.244 | 2.220 | 0.098 | 59.333 | 8697.29 |
| read | 4000 | 0.070 | 0.044 | 0.078 | 0.539 | 0.021 | 4.331 | 26854.85 |
| update | 4000 | 0.143 | 0.095 | 0.166 | 1.734 | 0.062 | 4.725 | 12941.14 |
| delete | 4000 | 0.082 | 0.049 | 0.084 | 2.093 | 0.028 | 6.238 | 24309.31 |

Latency quantiles use a bounded uniform reservoir of at most 2048 samples per CRUD per instance; they are approximate. Counts, mean, min, and max are accumulated online. The collector retains no response objects and no full timing history.
CRUD wall throughput ends at the final CRUD response. Index draining is measured separately and completes before Disk draining begins. Disk adapter I/O comes from its optional onIO observer; Disk.idle() waits for adapter work, not a remote fsync or EFS durability confirmation.