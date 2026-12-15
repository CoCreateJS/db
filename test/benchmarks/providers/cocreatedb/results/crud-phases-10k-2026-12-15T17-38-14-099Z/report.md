# CoCreateDB 10K independent CRUD phases

Commit: 87e857455dad21824f29d314ef6ef9053e6428be; Node: v26.15.0; Utils: d486049b5893b489d915c8200546ff1b4aea01b6; Tree size: 64; concurrency: 4; trials: 1.

Mode: normal; awaitIndex on mutation requests: false; specialized validation: rank-number. Fixture: test/fixtures/lifecycle.mjs createBenchmarkRecord; DB-generated UUIDs. Each trial used a fresh DB and local persistence directory. Request latency is measured around each DB request. Index and persistence drains are reported separately and are excluded from request latency. Immediate visibility probes run after timed mutation phases and are excluded from request timings.

## Operation medians

| Operation | Records | Execution (s) | Total incl. drain (s) | Ops/s | Avg (ms) | P50 (ms) | P95 (ms) | P99 (ms) | RSS after phase (MiB) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 10000 | 0.735 | 14.389 | 13614.02 | 0.2809 | 0.2104 | 0.4771 | 0.8983 | 276.09 |
| uuidRead | 10000 | 0.238 | 0.238 | 41972.12 | 0.0854 | 0.0685 | 0.1247 | 0.2065 | 283.47 |
| indexedRead | 10000 | 1.007 | 1.007 | 9930.97 | 0.3889 | 0.3141 | 0.5099 | 0.8344 | 324.41 |
| update | 10000 | 1.326 | 9.830 | 7538.76 | 0.5167 | 0.3918 | 0.7778 | 3.1070 | 291.63 |
| delete | 10000 | 0.332 | 6.810 | 30104.69 | 0.1230 | 0.1006 | 0.1803 | 0.2581 | 301.00 |

## Mutation phase drains

| After phase | Index drain (ms) | Persistence drain (ms) |
|---|---:|---:|
| create | 5042.37 | 8612.48 |
| update | 2097.60 | 6405.92 |
| delete | 3891.71 | 2586.32 |

CRUD lifecycle median: 32.275 seconds, including mutation phase drains. Peak RSS median: 327.79 MiB. Correctness checks passed for counts, UUID reads, indexed queries, updated revisions, deletion, and empty final state.

Individual trials are in `trial-1.json` through `trial-1.json`; aggregate data is in `summary.json`.
