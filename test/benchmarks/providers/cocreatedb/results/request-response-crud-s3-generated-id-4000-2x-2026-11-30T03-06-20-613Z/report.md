# Local DB CRUD request/response benchmark

Status: passed. Dataset: 4,000 records across 2 independent DB instances (2,000 records per organization). Operations: create, read, update, delete. Identity mode: DB-generated UUID and _id; fixture supplied neither.
Each process initialized its own standalone DB. There are no primary/worker roles and no IPC in the measured request path. Persistence: s3 persistence adapter at instance 1: s3://db-version-01/CoCreateDB/benchmarks/request-response-2026-11-30T03-06-20-613Z/org-1/; instance 2: s3://db-version-02-933581236574-us-east-1-an/CoCreateDB/benchmarks/request-response-2026-11-30T03-06-20-613Z/org-2/.
Each individual local `db.send()` CRUD request was timed. Create fixture construction was outside its timing interval.

- Total acknowledged CRUD requests: 12,400
- Sum of CRUD phase loop times (drain intervals excluded): 1825.69 ms
- Sum of index drain intervals after create, update, and delete: 1229.93 ms
- Sum of persistence drain intervals after create, update, and delete indexing: 13487.42 ms
- Total elapsed through persistence adapter idle(): 16471.45 ms
- Measured request/response interval on the slower instance: 1746.54 ms
- Combined request/response throughput: 7099.75 acknowledged requests/s
- Wall run rate, including fixture and loop overhead: 6791.94 requests/s

## Lifecycle checkpoints

| Instance | CRUD phase | CRUD phase time (ms) | Index backlog at request completion | Persistence backlog at request completion | Index drain (ms) | Persistence backlog at index completion | Persistence I/O in flight at index completion | Persistence drain (ms) | Persistence backlog after drain | Storage errors |
|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | create | 1192.70 | 2000 | 11 | 833.89 | 3005 | 16 | 7323.82 | 0 | 0 |
| 1 | update | 416.64 | 2000 | 0 | 207.62 | 2123 | 16 | 5037.01 | 0 | 0 |
| 1 | delete | 11.56 | 200 | 0 | 95.78 | 444 | 16 | 1126.60 | 0 | 0 |
| 2 | create | 1157.49 | 2000 | 12 | 865.12 | 3003 | 16 | 7281.22 | 0 | 0 |
| 2 | update | 460.79 | 2000 | 0 | 240.48 | 2123 | 16 | 5017.08 | 0 | 0 |
| 2 | delete | 22.09 | 200 | 0 | 124.33 | 444 | 16 | 1036.56 | 0 | 0 |

## S3 API I/O at index completion

### Instance 1

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Response content-length bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| get.s3-object | 5 | 5 | 0 | 0 | 5 | 0 | 519.64 | 175.53 | 0 |
| put.s3-object | 5085 | 5085 | 0 | 5085 | 0 | 0 | 198621.17 | 1393.05 | 0 |
| delete.s3-object | 76 | 60 | 16 | 60 | 0 | 0 | 2634.54 | 111.40 | 0 |

### Instance 2

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Response content-length bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| get.s3-object | 5 | 5 | 0 | 0 | 5 | 0 | 549.88 | 212.71 | 0 |
| put.s3-object | 5085 | 5085 | 0 | 5085 | 0 | 0 | 196861.02 | 1335.16 | 0 |
| delete.s3-object | 76 | 60 | 16 | 60 | 0 | 0 | 2552.23 | 112.98 | 0 |

## S3 API I/O after drain

### Instance 1

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Response content-length bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| get.s3-object | 5 | 5 | 0 | 0 | 5 | 0 | 519.64 | 175.53 | 0 |
| put.s3-object | 5263 | 5263 | 0 | 5263 | 0 | 0 | 204953.30 | 1393.05 | 0 |
| delete.s3-object | 326 | 326 | 0 | 326 | 0 | 0 | 10255.88 | 111.40 | 0 |

### Instance 2

| Persistence request | Started | Completed | In flight | Successful | Not found | Failed | Total elapsed (ms) | Max (ms) | Response content-length bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| get.s3-object | 5 | 5 | 0 | 0 | 5 | 0 | 549.88 | 212.71 | 0 |
| put.s3-object | 5263 | 5263 | 0 | 5263 | 0 | 0 | 203063.30 | 1335.16 | 0 |
| delete.s3-object | 326 | 326 | 0 | 326 | 0 | 0 | 10667.87 | 123.01 | 0 |


DB-to-Persistence adapter operation returns at the end of CRUD (mutation returns are admission acknowledgements, not physical writes):

### Instance 1

| Persistence API operation | Calls | Returned | Failed | Return time (ms) | Max call (ms) |
|---|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 180.83 | 180.829 |
| write.config | 4 | 4 | 0 | 0.50 | 0.274 |
| read.branch | 4 | 4 | 0 | 455.05 | 176.872 |
| write.leaf | 4003 | 4003 | 0 | 43.16 | 2.244 |
| write.branch | 1370 | 1370 | 0 | 7.54 | 0.414 |
| delete.branch | 126 | 126 | 0 | 0.75 | 0.076 |
| delete.leaf | 200 | 200 | 0 | 1.13 | 0.099 |

### Instance 2

| Persistence API operation | Calls | Returned | Failed | Return time (ms) | Max call (ms) |
|---|---:|---:|---:|---:|---:|
| read.config | 1 | 1 | 0 | 194.99 | 194.986 |
| write.config | 4 | 4 | 0 | 1.42 | 1.245 |
| read.branch | 4 | 4 | 0 | 471.90 | 214.269 |
| write.leaf | 4003 | 4003 | 0 | 60.80 | 5.184 |
| write.branch | 1371 | 1371 | 0 | 10.23 | 2.127 |
| delete.branch | 126 | 126 | 0 | 0.73 | 0.089 |
| delete.leaf | 200 | 200 | 0 | 1.35 | 0.083 |

## Per-instance combined throughput

| Instance | Organization | Requests | Elapsed (ms) | Throughput (ops/s) |
|---:|---|---:|---:|---:|
| 1 | 000000000000000000000001 | 6200 | 1801.95 | 3440.72 |
| 2 | 000000000000000000000002 | 6200 | 1825.69 | 3395.97 |

## Pooled operation results

| CRUD | Acknowledged | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min (ms) | Max (ms) | Request/response throughput (ops/s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 4000 | 0.560 | 0.142 | 0.297 | 2.323 | 0.091 | 699.695 | 3532.84 |
| read | 4000 | 0.086 | 0.049 | 0.094 | 0.624 | 0.030 | 35.969 | 23056.76 |
| update | 4000 | 0.212 | 0.150 | 0.254 | 2.039 | 0.081 | 33.157 | 8990.24 |
| delete | 400 | 0.080 | 0.070 | 0.102 | 0.494 | 0.042 | 2.511 | 19125.86 |

Latency quantiles use a bounded uniform reservoir of at most 2048 samples per CRUD per instance; they are approximate. Counts, mean, min, and max are accumulated online. The collector retains no response objects and no full timing history.
This fixture drains index and persistence after create, update, and delete phases so each final leaf state reaches its assigned storage before the next mutation phase. Individual CRUD latency excludes fixture construction. S3 API timings measure each request until response headers arrive; response body consumption is not included in that I/O latency. Persistence adapter idle waits for adapter work, not a remote durability confirmation.

The S3 API tables classify five startup GET 404 responses per instance as expected missing objects; they are not storage errors. Content-length reflects response headers, not the bytes uploaded in PUT request bodies. The bucket listing showed each generated organization ID under only its assigned bucket prefix.
