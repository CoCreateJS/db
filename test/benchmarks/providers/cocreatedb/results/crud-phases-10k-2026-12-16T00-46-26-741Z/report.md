# CoCreateDB 10K independent CRUD phases

Commit: 5eacf723fee7b473e4d821a5702d9867cbd74847; Node: v26.15.0; Utils: d486049b5893b489d915c8200546ff1b4aea01b6; Tree size: 64; concurrency: 4; trials: 3.

Mode: normal; awaitIndex on mutation requests: false; specialized validation: unconfigured. Fixture: test/fixtures/lifecycle.mjs createBenchmarkRecord; DB-generated UUIDs. Each trial used a fresh DB and local persistence directory. Request latency is measured around each DB request. Index and persistence drains are reported separately and are excluded from request latency. Immediate visibility probes run after timed mutation phases and are excluded from request timings.

## Operation medians

| Operation | Records | Execution (s) | Total incl. drain (s) | Ops/s | Avg (ms) | P50 (ms) | P95 (ms) | P99 (ms) | RSS after phase (MiB) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 10000 | 1.215 | 19.547 | 8231.80 | 0.4619 | 0.3249 | 0.6294 | 2.6865 | 283.61 |
| uuidRead | 10000 | 0.352 | 0.352 | 28374.60 | 0.1238 | 0.1057 | 0.1523 | 0.3840 | 290.26 |
| indexedRead | 10000 | 1.589 | 1.589 | 6295.01 | 0.6157 | 0.4763 | 0.8538 | 3.2443 | 330.26 |
| update | 10000 | 1.344 | 12.655 | 7441.54 | 0.5176 | 0.4194 | 0.6884 | 2.8465 | 305.25 |
| delete | 10000 | 0.549 | 9.175 | 18205.42 | 0.2037 | 0.1660 | 0.3052 | 0.7805 | 305.41 |

## Mutation phase drains

| After phase | Index drain (ms) | Persistence drain (ms) |
|---|---:|---:|
| create | 6906.51 | 11341.78 |
| update | 2775.74 | 8554.18 |
| delete | 5429.70 | 3210.29 |

CRUD lifecycle median: 43.022 seconds, including mutation phase drains. Peak RSS median: 344.20 MiB. Correctness checks passed for counts, UUID reads, indexed queries, updated revisions, deletion, and empty final state.

Individual trials are in `trial-1.json` through `trial-3.json`; aggregate data is in `summary.json`.
