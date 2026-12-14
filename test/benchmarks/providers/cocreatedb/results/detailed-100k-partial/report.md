# Detailed 100k CRUD comparison — partial report

The long run was stopped after the host was found swapping. This report preserves the completed create and update comparisons; raw trial data is in [progress.json](progress.json).

## Conditions

- Baseline: `6a44c7e63a99a51908da9d197d810f95a3891c9c` (pre-refactor worktree).
- Current: `966c729c9e973c21a68b0eea2bf384590de829a2`.
- Three trials per completed implementation and scenario; 100,000 measured requests; concurrency 4.
- The document fixture uses `test/fixtures/lifecycle.mjs` and normal DB-built indexes. Update seeded the same 100,000 records on both versions. Unique create started from an empty primary.
- Request latency measures `db.execute()` through its response. Index drain and persistence drain are reported separately. Total completion is request phase + index drain + persistence drain; dataset setup and post-close verification are excluded.
- Median metrics are reported across the three trials. Both implementations had matching fixture hashes, and seven persisted UUID samples per write scenario passed after close and reopen.

## Request measurements

| Operation | Baseline ops/sec | Current ops/sec | Change % | Baseline avg ms | Current avg ms | Baseline p50 ms | Current p50 ms | Baseline p95 ms | Current p95 ms | Baseline p99 ms | Current p99 ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Create unique | 15,543.7 | 18,530.3 | +19.2% | 0.2522 | 0.2114 | 0.1888 | 0.1498 | 0.3311 | 0.2792 | 0.7010 | 0.5543 |
| Update by UUID | 19,680.4 | 19,434.5 | -1.2% | 0.2025 | 0.2049 | 0.1690 | 0.1738 | 0.2724 | 0.2829 | 0.4395 | 0.3900 |

## Memory and persistence completion

| Operation | Baseline peak RSS | Current peak RSS | Baseline index drain | Current index drain | Baseline persistence drain | Current persistence drain | Baseline total completion | Current total completion |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Create unique | 834 MiB | 1,781 MiB | 16.0 s | 27.2 s | 18.9 s | 235.7 s | 41.1 s | 268.4 s |
| Update by UUID | 966 MiB | 2,229 MiB | 4.6 s | 9.7 s | 18.4 s | 358.5 s | 28.0 s | 373.4 s |

Final oplogs after close were zero bytes in both cases. Baseline left no oplog files; current left 10 empty log files.

Median filesystem operation counts for the whole trial (fixture setup, request work and drain):

| Operation | Implementation | mkdir | open | readFile | rename | writeFile | unlink | truncate |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| Create unique | Baseline | 15 | 8 | 27 | 153,014 | 153,015 | 1 | 0 |
| Create unique | Current | 153,026 | 363,832 | 26 | 153,015 | 153,015 | 153,009 | 181,901 |
| Update by UUID | Baseline | 15 | 8 | 27 | 153,047 | 153,048 | 3,124 | 0 |
| Update by UUID | Current | 153,027 | 574,481 | 26 | 153,016 | 153,016 | 156,133 | 288,787 |

The request responses are faster for unique create and nearly even for UUID updates, while index and persistence completion, peak RSS, and filesystem calls regress substantially on current. The drain and filesystem differences coincide with the current oplog materialization path; this benchmark does not isolate each individual filesystem operation as a causal factor.

## Environment caveat and remaining scenarios

At interruption, `/swapfile` was active (4 GiB configured, about 645 MiB in use). The exact swap use during each trial was not captured, so the latency and completion comparisons are environmentally contaminated and should be repeated after swap is disabled. No production code was changed.

Baseline delete completed three trials, but the current delete trial was interrupted during persistence drain and was not checkpointed. Read scenarios and the mixed CRUD comparison did not start. No read performance result is available in this report.
