# CoCreateDB 10K independent CRUD phases

Commit: e8c880026b0717b3801d46b16ae1631c2f7bd823; Node: v26.15.0; Utils: d486049b5893b489d915c8200546ff1b4aea01b6; Tree size: 64; concurrency: 4; trials: 3.

Fixture: test/fixtures/lifecycle.mjs createBenchmarkRecord; DB-generated UUIDs. Each trial used a fresh DB and local persistence directory. Request latency is measured around each DB request. Index and persistence drains are reported separately and are excluded from request latency.

## Operation medians

| Operation | Records | Execution (s) | Total incl. drain (s) | Ops/s | Avg (ms) | P50 (ms) | P95 (ms) | P99 (ms) | RSS after phase (MiB) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 10000 | 0.900 | 15.441 | 11113.64 | 0.3435 | 0.2236 | 0.6024 | 1.1720 | 281.64 |
| uuidRead | 10000 | 0.237 | 0.237 | 42136.89 | 0.0851 | 0.0723 | 0.1241 | 0.1716 | 286.64 |
| indexedRead | 10000 | 1.022 | 1.022 | 9783.86 | 0.3964 | 0.3203 | 0.5381 | 0.8146 | 329.11 |
| update | 10000 | 0.861 | 9.586 | 11610.64 | 0.3341 | 0.2836 | 0.4820 | 0.6988 | 304.34 |
| delete | 10000 | 0.381 | 7.816 | 26238.32 | 0.1422 | 0.1297 | 0.1982 | 0.2920 | 308.96 |

## Mutation phase drains

| After phase | Index drain (ms) | Persistence drain (ms) |
|---|---:|---:|
| create | 5315.39 | 9310.81 |
| update | 2146.22 | 6616.56 |
| delete | 4588.47 | 2780.90 |

CRUD lifecycle median: 34.268 seconds, including mutation phase drains. Peak RSS median: 341.98 MiB. Correctness checks passed for counts, UUID reads, indexed queries, updated revisions, deletion, and empty final state.

Individual trials are in `trial-1.json` through `trial-3.json`; aggregate data is in `summary.json`.
