# CoCreateDB 10K independent CRUD phases

Commit: 87e857455dad21824f29d314ef6ef9053e6428be; Node: v26.15.0; Utils: d486049b5893b489d915c8200546ff1b4aea01b6; Tree size: 64; concurrency: 4; trials: 1.

Mode: normal; awaitIndex on mutation requests: false; specialized validation: unconfigured. Fixture: test/fixtures/lifecycle.mjs createBenchmarkRecord; DB-generated UUIDs. Each trial used a fresh DB and local persistence directory. Request latency is measured around each DB request. Index and persistence drains are reported separately and are excluded from request latency. Immediate visibility probes run after timed mutation phases and are excluded from request timings.

## Operation medians

| Operation | Records | Execution (s) | Total incl. drain (s) | Ops/s | Avg (ms) | P50 (ms) | P95 (ms) | P99 (ms) | RSS after phase (MiB) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 10000 | 0.820 | 14.646 | 12199.56 | 0.3119 | 0.2210 | 0.5141 | 0.7962 | 282.21 |
| uuidRead | 10000 | 0.247 | 0.247 | 40408.67 | 0.0887 | 0.0717 | 0.1246 | 0.2194 | 288.59 |
| indexedRead | 10000 | 1.064 | 1.064 | 9402.85 | 0.4124 | 0.3311 | 0.5353 | 0.7076 | 329.38 |
| update | 10000 | 0.862 | 9.212 | 11600.78 | 0.3349 | 0.2805 | 0.4795 | 1.2795 | 302.13 |
| delete | 10000 | 0.415 | 6.958 | 24122.34 | 0.1522 | 0.1302 | 0.1847 | 0.6250 | 307.05 |

## Mutation phase drains

| After phase | Index drain (ms) | Persistence drain (ms) |
|---|---:|---:|
| create | 4984.86 | 8841.47 |
| update | 2075.46 | 6275.01 |
| delete | 3985.13 | 2558.60 |

CRUD lifecycle median: 32.128 seconds, including mutation phase drains. Peak RSS median: 342.13 MiB. Correctness checks passed for counts, UUID reads, indexed queries, updated revisions, deletion, and empty final state.

Individual trials are in `trial-1.json` through `trial-1.json`; aggregate data is in `summary.json`.
