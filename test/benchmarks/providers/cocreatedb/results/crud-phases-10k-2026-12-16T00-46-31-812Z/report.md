# CoCreateDB 10K independent CRUD phases

Commit: 5eacf723fee7b473e4d821a5702d9867cbd74847; Node: v26.15.0; Utils: d486049b5893b489d915c8200546ff1b4aea01b6; Tree size: 64; concurrency: 4; trials: 3.

Mode: normal; awaitIndex on mutation requests: false; specialized validation: unconfigured. Fixture: test/fixtures/lifecycle.mjs createBenchmarkRecord; DB-generated UUIDs. Each trial used a fresh DB and local persistence directory. Request latency is measured around each DB request. Index and persistence drains are reported separately and are excluded from request latency. Immediate visibility probes run after timed mutation phases and are excluded from request timings.

## Operation medians

| Operation | Records | Execution (s) | Total incl. drain (s) | Ops/s | Avg (ms) | P50 (ms) | P95 (ms) | P99 (ms) | RSS after phase (MiB) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 10000 | 1.356 | 19.802 | 7372.01 | 0.5220 | 0.3272 | 0.9637 | 3.7169 | 284.19 |
| uuidRead | 10000 | 0.367 | 0.367 | 27244.39 | 0.1309 | 0.1038 | 0.1540 | 0.3227 | 291.30 |
| indexedRead | 10000 | 1.641 | 1.641 | 6094.29 | 0.6347 | 0.4863 | 1.2682 | 3.2738 | 329.81 |
| update | 10000 | 1.344 | 12.436 | 7442.84 | 0.5197 | 0.4240 | 0.6371 | 2.8328 | 308.03 |
| delete | 10000 | 0.596 | 9.347 | 16791.48 | 0.2220 | 0.1658 | 0.2587 | 2.2733 | 313.29 |

## Mutation phase drains

| After phase | Index drain (ms) | Persistence drain (ms) |
|---|---:|---:|
| create | 6803.80 | 11182.77 |
| update | 2887.74 | 8172.20 |
| delete | 5453.11 | 3066.57 |

CRUD lifecycle median: 42.689 seconds, including mutation phase drains. Peak RSS median: 345.32 MiB. Correctness checks passed for counts, UUID reads, indexed queries, updated revisions, deletion, and empty final state.

Individual trials are in `trial-1.json` through `trial-3.json`; aggregate data is in `summary.json`.
