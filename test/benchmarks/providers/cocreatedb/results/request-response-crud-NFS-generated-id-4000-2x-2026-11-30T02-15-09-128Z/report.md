# Local DB CRUD request/response benchmark

Status: passed. Dataset: 4,000 records across 2 independent DB instances (2,000 records per organization). Operations: create, read, update, delete. Identity mode: DB-generated UUID and _id; fixture supplied neither.
Each process initialized its own standalone DB. There are no primary/worker roles and no IPC in the measured request path. Persistence: NFS via Disk adapter at instance 1: `/mnt/efs/db/CoCreateDB/benchmarks/request-response-nfs-4000-2x-2026-11-30-rerun3/org-1`; instance 2: `/home/ubuntu/Dev/CoCreateJS/modules/db/efs/CoCreateDB/benchmarks/request-response-nfs-4000-2x-2026-11-30-rerun3/org-2`.
Each individual local `db.send()` CRUD request was timed. Create fixture construction was outside its timing interval.

- Total acknowledged CRUD requests: 16,000
- Concurrent wall time through CRUD responses: 1202.81 ms
- Index drain after CRUD: 183.38 ms
- Disk drain after index completion: 1097.21 ms
- Total elapsed through Disk.idle(): 2495.85 ms
- Measured request/response interval on the slower instance: 1098.71 ms
- Combined request/response throughput: 14562.59 acknowledged requests/s
- Wall run rate, including fixture and loop overhead: 13302.19 requests/s

## Lifecycle checkpoints

| Instance | CRUD time (ms) | Index backlog after CRUD | Persistence backlog after CRUD | Disk queue groups after CRUD | Index drain (ms) | Persistence backlog at index end | Disk queue groups at index end | Disk drain (ms) | Disk errors after drain |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 1202.81 | 2000 | 15 | 4 | 170.35 | 2015 | 5 | 1058.09 | 0 |
| 2 | 1199.75 | 2000 | 15 | 4 | 183.38 | 2015 | 5 | 1097.21 | 0 |

## Disk adapter I/O at index completion

### Instance 1

| File operation | Started | Completed | In flight | Successful | ENOENT | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 3.06 | 3.06 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 31.89 | 17.07 | 0 |
| write.config | 2 | 1 | 1 | 1 | 0 | 0 | 1369.74 | 1369.74 | 220 |
| write.branch | 11 | 0 | 11 | 0 | 0 | 0 | 0.00 | 0.00 | 0 |

### Instance 2

| File operation | Started | Completed | In flight | Successful | ENOENT | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 9.21 | 9.21 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 40.05 | 27.70 | 0 |
| write.config | 1 | 0 | 1 | 0 | 0 | 0 | 0.00 | 0.00 | 0 |
| write.branch | 11 | 0 | 11 | 0 | 0 | 0 | 0.00 | 0.00 | 0 |

## Disk adapter I/O after drain

### Instance 1

| File operation | Started | Completed | In flight | Successful | ENOENT | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 3.06 | 3.06 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 31.89 | 17.07 | 0 |
| write.config | 2 | 2 | 0 | 2 | 0 | 0 | 1440.62 | 1369.74 | 733 |
| write.branch | 11 | 11 | 0 | 11 | 0 | 0 | 15584.38 | 1435.57 | 3645 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 12.65 | 4.15 | 0 |
| delete.leaf | 2000 | 2000 | 0 | 2000 | 0 | 0 | 1711.33 | 7.28 | 0 |
| write.leaf | 3 | 3 | 0 | 3 | 0 | 0 | 90.26 | 33.92 | 345 |

### Instance 2

| File operation | Started | Completed | In flight | Successful | ENOENT | Failed | Total elapsed (ms) | Max (ms) | Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 0 | 1 | 0 | 9.21 | 9.21 | 0 |
| read.branch | 4 | 4 | 0 | 0 | 4 | 0 | 40.05 | 27.70 | 0 |
| write.config | 2 | 2 | 0 | 2 | 0 | 0 | 1517.79 | 1397.78 | 733 |
| write.branch | 11 | 11 | 0 | 11 | 0 | 0 | 16382.89 | 1540.88 | 3645 |
| read.file | 4 | 4 | 0 | 0 | 4 | 0 | 28.05 | 10.38 | 0 |
| delete.leaf | 2000 | 2000 | 0 | 2000 | 0 | 0 | 1609.52 | 5.77 | 0 |
| write.leaf | 3 | 3 | 0 | 3 | 0 | 0 | 214.77 | 76.63 | 345 |


DB-to-Disk adapter operation returns at the end of CRUD (mutation returns are admission acknowledgements, not physical writes):

### Instance 1

| Disk API operation | Calls | Returned | Failed | Return time (ms) | Max call (ms) |
|---|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 1 | 4.12 | 4.122 |
| write.config | 4 | 4 | 0 | 0.80 | 0.414 |
| read.branch | 4 | 4 | 4 | 32.47 | 17.201 |
| write.leaf | 3 | 3 | 0 | 0.71 | 0.412 |
| write.branch | 11 | 11 | 0 | 0.51 | 0.094 |

### Instance 2

| Disk API operation | Calls | Returned | Failed | Return time (ms) | Max call (ms) |
|---|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 1 | 10.62 | 10.616 |
| write.config | 4 | 4 | 0 | 0.71 | 0.330 |
| read.branch | 4 | 4 | 4 | 42.18 | 27.801 |
| write.leaf | 3 | 3 | 0 | 0.65 | 0.322 |
| write.branch | 11 | 11 | 0 | 0.56 | 0.112 |

## Per-instance combined throughput

| Instance | Organization | Requests | Elapsed (ms) | Throughput (ops/s) |
|---:|---|---:|---:|---:|
| 1 | 000000000000000000000001 | 8000 | 1202.81 | 6651.09 |
| 2 | 000000000000000000000002 | 8000 | 1199.75 | 6668.06 |

## Pooled operation results

| CRUD | Acknowledged | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min (ms) | Max (ms) | Request/response throughput (ops/s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 4000 | 0.250 | 0.143 | 0.369 | 2.263 | 0.084 | 72.201 | 7825.58 |
| read | 4000 | 0.073 | 0.044 | 0.081 | 0.990 | 0.026 | 4.559 | 26793.60 |
| update | 4000 | 0.141 | 0.097 | 0.164 | 1.304 | 0.064 | 9.797 | 13662.48 |
| delete | 4000 | 0.083 | 0.052 | 0.088 | 1.556 | 0.030 | 7.124 | 24068.16 |

Latency quantiles use a bounded uniform reservoir of at most 2048 samples per CRUD per instance; they are approximate. Counts, mean, min, and max are accumulated online. The collector retains no response objects and no full timing history.
CRUD wall throughput ends at the final CRUD response. Index draining is measured separately and completes before Disk draining begins. Disk adapter I/O comes from its optional onIO observer; Disk.idle() waits for adapter work, not a remote fsync or EFS durability confirmation.