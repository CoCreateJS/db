# CoCreateDB indexed-event and awaitIndex 10K comparison

Current commit: `c849e524c96c733d1b49711fbf743be7eba0bac1`. Existing baseline: `4bc1c21`; its saved three-trial results were reused without rerunning. Node v26.15.0; Utils `d486049b5893b489d915c8200546ff1b4aea01b6`; Tree size 64; concurrency 4; 10,000 requests per phase; local filesystem persistence; swap disabled. Current normal and awaited configurations each ran exactly two fresh-database trials.

The fixture, document fields, UUID generation, and persistence setup match the saved CRUD phase baseline. Normal CRUD omitted `awaitIndex`. Awaited CRUD set `awaitIndex: true` on create, update, and delete only; reads omitted it.

## Per-operation comparison medians

| Operation | Configuration | Ops/s | Throughput vs baseline | Avg (ms) | P50 (ms) | P95 (ms) | P99 (ms) | Index drain (ms) | Persistence drain (ms) | Total incl. drain (s) | RSS after phase (MiB) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| create | Baseline 4bc1c21 | 11113.64 | — | 0.3435 | 0.2236 | 0.6024 | 1.1720 | 5315 | 9311 | 15.441 | 281.64 |
| create | c849e52 normal | 9248.90 | -16.8% | 0.4639 | 0.3053 | 0.8118 | 2.8350 | 6523 | 8658 | 16.389 | 282.98 |
| create | c849e52 awaitIndex | 149.93 | -98.7% | 26.7463 | 23.8588 | 45.7629 | 92.1907 | 0 | 11706 | 78.647 | 274.80 |
| uuidRead | Baseline 4bc1c21 | 42136.89 | — | 0.0851 | 0.0723 | 0.1241 | 0.1716 | 0 | 0 | 0.237 | 286.64 |
| uuidRead | c849e52 normal | 43182.35 | +2.5% | 0.0835 | 0.0711 | 0.1225 | 0.1673 | 0 | 0 | 0.232 | 288.52 |
| uuidRead | c849e52 awaitIndex | 38550.35 | -8.5% | 0.0945 | 0.0755 | 0.1518 | 0.2872 | 0 | 0 | 0.260 | 290.30 |
| indexedRead | Baseline 4bc1c21 | 9783.86 | — | 0.3964 | 0.3203 | 0.5381 | 0.8146 | 0 | 0 | 1.022 | 329.11 |
| indexedRead | c849e52 normal | 9931.47 | +1.5% | 0.3907 | 0.3169 | 0.5000 | 0.7215 | 0 | 0 | 1.007 | 330.78 |
| indexedRead | c849e52 awaitIndex | 8808.89 | -10.0% | 0.4400 | 0.3326 | 0.6185 | 2.0152 | 0 | 0 | 1.140 | 326.24 |
| update | Baseline 4bc1c21 | 11610.64 | — | 0.3341 | 0.2836 | 0.4820 | 0.6988 | 2146 | 6617 | 9.586 | 304.34 |
| update | c849e52 normal | 11672.14 | +0.5% | 0.3329 | 0.2836 | 0.4776 | 0.7978 | 2131 | 6495 | 9.482 | 306.51 |
| update | c849e52 awaitIndex | 931.29 | -92.0% | 4.2733 | 3.9785 | 5.8519 | 10.6464 | 0 | 5596 | 16.336 | 307.87 |
| delete | Baseline 4bc1c21 | 26238.32 | — | 0.1422 | 0.1297 | 0.1982 | 0.2920 | 4588 | 2781 | 7.816 | 308.96 |
| delete | c849e52 normal | 26959.07 | +2.7% | 0.1379 | 0.1235 | 0.1845 | 0.2841 | 4101 | 2971 | 7.443 | 310.45 |
| delete | c849e52 awaitIndex | 152.90 | -99.4% | 26.1671 | 23.9165 | 35.3192 | 58.5879 | 0 | 3733 | 69.216 | 374.62 |

## Full lifecycle

| Configuration | CRUD lifecycle incl. drains (s) | Peak RSS (MiB) | Trials |
|---|---:|---:|---:|
| Baseline 4bc1c21 | 34.268 | 341.98 | 3 |
| c849e52 normal | 34.553 | 342.49 | 2 |
| c849e52 awaitIndex | 165.598 | 374.62 | 2 |

## Awaited mutation visibility

Immediately after each timed mutation phase, before phase result validation or drain, the runner queried the indexed `rank` field for rank 9999. Create and update returned the expected UUID; delete returned no match.

| Trial | Mutation | Rank | Result | Query time (ms) |
|---|---|---:|---|---:|
| Trial 1 | create | 9999 | pass | 2.291 |
| Trial 1 | update | 9999 | pass | 4.991 |
| Trial 1 | delete | 9999 | pass | 0.279 |
| Trial 2 | create | 9999 | pass | 2.522 |
| Trial 2 | update | 9999 | pass | 1.027 |
| Trial 2 | delete | 9999 | pass | 0.262 |

Additional checks after indexing and persistence drain verified 10,000 creates, 10,000 UUID reads, 10,000 indexed reads, all 10,000 updated revisions, and an empty database after 10,000 deletes. A separate EventEmitter smoke check on the current commit completed create/update/delete with `awaitIndex` and filtered reads; six indexed events were observed. The measured benchmark retained the existing serverless runtime setup for baseline comparability.

## Artifacts

- Baseline report: [`crud-phases-10k-2026-12-15T16-10-09-531Z`](crud-phases-10k-2026-12-15T16-10-09-531Z/report.md)
- Current normal trials: [`crud-phases-10k-2026-12-15T16-41-26-860Z`](crud-phases-10k-2026-12-15T16-41-26-860Z/report.md)
- Current awaited trials: [`crud-phases-10k-2026-12-15T16-42-44-630Z`](crud-phases-10k-2026-12-15T16-42-44-630Z/report.md)
- Raw combined data: [`comparison.json`](comparison.json)

Awaited mutations show severe throughput and latency regressions relative to both baseline and normal mode; this is reported without production changes.
