# CoCreateDB 10K independent CRUD phases

Commit: 5eacf723fee7b473e4d821a5702d9867cbd74847; Node: v26.15.0; Utils: d486049b5893b489d915c8200546ff1b4aea01b6; Tree size: 64; concurrency: 4; trials: 3.

Mode: normal; awaitIndex on mutation requests: false; specialized validation: unconfigured. Fixture: test/fixtures/lifecycle.mjs createBenchmarkRecord; DB-generated UUIDs. Each trial used a fresh DB and local persistence directory. Request latency is measured around each DB request. Index and persistence drains are reported separately and are excluded from request latency. Immediate visibility probes run after timed mutation phases and are excluded from request timings.

## Operation medians

| Operation | Records | Execution (s) | Total incl. drain (s) | Ops/s | Avg (ms) | P50 (ms) | P95 (ms) | P99 (ms) | RSS after phase (MiB) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 10000 | 0.852 | 16.494 | 11734.99 | 0.3265 | 0.2234 | 0.5483 | 1.1871 | 283.34 |
| uuidRead | 10000 | 0.268 | 0.268 | 37308.46 | 0.0968 | 0.0761 | 0.1526 | 0.3419 | 288.39 |
| indexedRead | 10000 | 1.156 | 1.156 | 8651.86 | 0.4471 | 0.3370 | 0.6650 | 1.1539 | 330.77 |
| update | 10000 | 0.957 | 10.386 | 10445.15 | 0.3711 | 0.2967 | 0.5973 | 1.0382 | 307.89 |
| delete | 10000 | 0.399 | 7.703 | 25033.24 | 0.1489 | 0.1345 | 0.2002 | 0.3758 | 311.98 |

## Mutation phase drains

| After phase | Index drain (ms) | Persistence drain (ms) |
|---|---:|---:|
| create | 5421.82 | 10164.34 |
| update | 2409.50 | 7109.02 |
| delete | 4454.78 | 2780.82 |

CRUD lifecycle median: 36.015 seconds, including mutation phase drains. Peak RSS median: 344.87 MiB. Correctness checks passed for counts, UUID reads, indexed queries, updated revisions, deletion, and empty final state.

Individual trials are in `trial-1.json` through `trial-3.json`; aggregate data is in `summary.json`.
