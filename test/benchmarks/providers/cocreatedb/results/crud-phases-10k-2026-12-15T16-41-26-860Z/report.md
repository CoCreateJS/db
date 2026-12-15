# CoCreateDB 10K independent CRUD phases (normal)

Commit: c849e524c96c733d1b49711fbf743be7eba0bac1; Node: v26.15.0; Utils: d486049b5893b489d915c8200546ff1b4aea01b6; Tree size: 64; concurrency: 4; trials: 2.

Mode: normal; awaitIndex on mutations: false. Each trial used a fresh DB, shared lifecycle fixture, and local persistence. Swap was disabled.

| Operation | Records | Execution (s) | Total incl. drain (s) | Ops/s | Avg (ms) | P50 (ms) | P95 (ms) | P99 (ms) | RSS after phase (MiB) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| create | 10000.0 | 1.208 | 16.389 | 9248.90 | 0.4639 | 0.3053 | 0.8118 | 2.8350 | 282.98 |
| uuidRead | 10000.0 | 0.232 | 0.232 | 43182.35 | 0.0835 | 0.0711 | 0.1225 | 0.1673 | 288.52 |
| indexedRead | 10000.0 | 1.007 | 1.007 | 9931.47 | 0.3907 | 0.3169 | 0.5000 | 0.7215 | 330.78 |
| update | 10000.0 | 0.857 | 9.482 | 11672.14 | 0.3329 | 0.2836 | 0.4776 | 0.7978 | 306.51 |
| delete | 10000.0 | 0.371 | 7.443 | 26959.07 | 0.1379 | 0.1235 | 0.1845 | 0.2841 | 310.45 |

## Mutation drains

| Phase | Index drain (ms) | Persistence drain (ms) |
|---|---:|---:|
| create | 6522.55 | 8657.61 |
| update | 2130.65 | 6494.73 |
| delete | 4101.31 | 2970.90 |

CRUD lifecycle median: 34.553 s. Peak RSS median: 342.49 MiB. Correctness: passed.

Raw trials: `trial-1.json`, `trial-2.json`; aggregate: `summary.json`.
