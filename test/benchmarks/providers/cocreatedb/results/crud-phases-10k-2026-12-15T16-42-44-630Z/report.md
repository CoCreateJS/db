# CoCreateDB 10K independent CRUD phases (awaited)

Commit: c849e524c96c733d1b49711fbf743be7eba0bac1; Node: v26.15.0; Utils: d486049b5893b489d915c8200546ff1b4aea01b6; Tree size: 64; concurrency: 4; trials: 2.

Mode: awaited; awaitIndex on mutations: true. Each trial used a fresh DB, shared lifecycle fixture, and local persistence. Swap was disabled.

| Operation | Records | Execution (s) | Total incl. drain (s) | Ops/s | Avg (ms) | P50 (ms) | P95 (ms) | P99 (ms) | RSS after phase (MiB) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 10000.0 | 66.940 | 78.647 | 149.93 | 26.7463 | 23.8588 | 45.7629 | 92.1907 | 274.80 |
| uuidRead | 10000.0 | 0.260 | 0.260 | 38550.35 | 0.0945 | 0.0755 | 0.1518 | 0.2872 | 290.30 |
| indexedRead | 10000.0 | 1.140 | 1.140 | 8808.89 | 0.4400 | 0.3326 | 0.6185 | 2.0152 | 326.24 |
| update | 10000.0 | 10.740 | 16.336 | 931.29 | 4.2733 | 3.9785 | 5.8519 | 10.6464 | 307.87 |
| delete | 10000.0 | 65.483 | 69.216 | 152.90 | 26.1671 | 23.9165 | 35.3192 | 58.5879 | 374.62 |

## Mutation drains

| Phase | Index drain (ms) | Persistence drain (ms) |
|---|---:|---:|
| create | 0.37 | 11706.19 |
| update | 0.13 | 5595.73 |
| delete | 0.06 | 3733.42 |

CRUD lifecycle median: 165.598 s. Peak RSS median: 374.62 MiB. Correctness: passed.

Immediate indexed visibility checks, run after measured phases: [{"create": {"passed": true, "elapsedMs": 2.291310999993584, "rank": 9999}, "update": {"passed": true, "elapsedMs": 4.991161999991164, "rank": 9999}, "delete": {"passed": true, "elapsedMs": 0.27877799997804686, "rank": 9999}}, {"create": {"passed": true, "elapsedMs": 2.5218279999971855, "rank": 9999}, "update": {"passed": true, "elapsedMs": 1.0270719999971334, "rank": 9999}, "delete": {"passed": true, "elapsedMs": 0.2620079999906011, "rank": 9999}}]

Raw trials: `trial-1.json`, `trial-2.json`; aggregate: `summary.json`.
