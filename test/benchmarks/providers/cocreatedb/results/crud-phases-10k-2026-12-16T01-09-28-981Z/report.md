# CoCreateDB 10K independent CRUD phases

Commit: 77b6dd49f1edb24e923356d46e4d8db74a5fe210; Node: v26.15.0; Utils: 7dd724c7b512c0e0c60f5488b65260fe081a7ca2; Tree size: 64; concurrency: 4; trials: 3.

Mode: normal; awaitIndex on mutation requests: false; specialized validation: unconfigured. Fixture: test/fixtures/lifecycle.mjs createBenchmarkRecord; DB-generated UUIDs. Each trial used a fresh DB and local persistence directory. Request latency is measured around each DB request. Index and persistence drains are reported separately and are excluded from request latency. Immediate visibility probes run after timed mutation phases and are excluded from request timings.

## Operation medians

| Operation | Records | Execution (s) | Total incl. drain (s) | Ops/s | Avg (ms) | P50 (ms) | P95 (ms) | P99 (ms) | RSS after phase (MiB) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 10000 | 0.988 | 15.851 | 10124.00 | 0.3776 | 0.2835 | 0.5772 | 2.4564 | 282.85 |
| uuidRead | 10000 | 0.251 | 0.251 | 39893.92 | 0.0906 | 0.0733 | 0.1342 | 0.2082 | 290.48 |
| indexedRead | 10000 | 1.170 | 1.170 | 8544.09 | 0.4535 | 0.3333 | 0.6161 | 2.6663 | 330.40 |
| update | 10000 | 1.113 | 9.732 | 8987.01 | 0.4316 | 0.3150 | 0.6252 | 2.7246 | 310.25 |
| delete | 10000 | 0.432 | 7.977 | 23163.87 | 0.1607 | 0.1437 | 0.2042 | 0.3353 | 289.78 |

## Mutation phase drains

| After phase | Index drain (ms) | Persistence drain (ms) |
|---|---:|---:|
| create | 5913.96 | 8762.68 |
| update | 2155.11 | 6542.33 |
| delete | 4764.28 | 2681.27 |

CRUD lifecycle median: 37.268 seconds, including mutation phase drains. Peak RSS median: 346.04 MiB. Correctness checks passed for counts, UUID reads, indexed queries, updated revisions, deletion, and empty final state.

Individual trials are in `trial-1.json` through `trial-3.json`; aggregate data is in `summary.json`.
