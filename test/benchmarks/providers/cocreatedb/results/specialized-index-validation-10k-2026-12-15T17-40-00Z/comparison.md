# CoCreateDB specialized index validation and performance

Tested commit: `87e857455dad21824f29d314ef6ef9053e6428be` (`@cocreate/db` 2.1.2). Local dependencies were current and aligned with `origin/dev`: Utils 3.2.0 at `d486049b5893b489d915c8200546ff1b4aea01b6`, Config 3.0.2 at `5bc257c21f569cdb9e4a032527a5741b143dbac3`, and Coson 2.0.1 at `b65cacfe656598e6111843adfcb3641da00f765b`. Node v26.15.0; Linux 7.0.0-1021-aws x86_64; adaptive mode with fresh local filesystem persistence per trial; Tree size 64; concurrency 4; swap disabled. Each current configuration ran exactly one fresh-database trial with 10,000 requests in each CRUD phase and local filesystem persistence.

Historical reference: `c849e524c96c733d1b49711fbf743be7eba0bac1`, previously recorded normal CRUD results (two-trial median); the historical benchmark was not rerun. Historical lifecycle was 34.553s, peak RSS 342.49 MiB.

Trial A used the same DB implementation with validators registered but no specialized definitions on the benchmark array. Trial B configured `indexes.rank.type = number` on that logical parent array; `rank` was present in every fixture object. Both used the normal hierarchical `DB.execute` path. `awaitIndex` was disabled.

**Setup difference:** Trial B explicitly created the parent array metadata before timing. In Trial A the existing harness created that metadata implicitly during the first timed create. This is one metadata operation; it slightly limits strict create-phase comparability. All 10,000 timed object requests and the fixture were otherwise identical. Historical reference values come from the saved report and are not a fresh matched trial.

## CRUD phase results

Latency cells show average / p50 / p95 / p99 in milliseconds. Change columns are throughput percentages: historical→A estimates the cost of having validation support available but unconfigured; A→B captures configured validation plus single-trial run variation.

| Operation | Historical ops/s; avg/p50/p95/p99 | Trial A ops/s; avg/p50/p95/p99 | Trial B ops/s; avg/p50/p95/p99 | Throughput historical→A | Throughput A→B |
|---|---|---|---|---:|---:|
| create | 9248.90 ops/s; 0.4639/0.3053/0.8118/2.8350 ms | 12199.56 ops/s; 0.3119/0.2210/0.5141/0.7962 ms | 13614.02 ops/s; 0.2809/0.2104/0.4771/0.8983 ms | 31.90% | 11.59% |
| UUID read | 43182.35 ops/s; 0.0835/0.0711/0.1225/0.1673 ms | 40408.67 ops/s; 0.0887/0.0717/0.1246/0.2194 ms | 41972.12 ops/s; 0.0854/0.0685/0.1247/0.2065 ms | -6.42% | 3.87% |
| indexed read | 9931.47 ops/s; 0.3907/0.3169/0.5000/0.7215 ms | 9402.85 ops/s; 0.4124/0.3311/0.5353/0.7076 ms | 9930.97 ops/s; 0.3889/0.3141/0.5099/0.8344 ms | -5.32% | 5.62% |
| update | 11672.14 ops/s; 0.3329/0.2836/0.4776/0.7978 ms | 11600.78 ops/s; 0.3349/0.2805/0.4795/1.2795 ms | 7538.76 ops/s; 0.5167/0.3918/0.7778/3.1070 ms | -0.61% | -35.02% |
| delete | 26959.07 ops/s; 0.1379/0.1235/0.1845/0.2841 ms | 24122.34 ops/s; 0.1522/0.1302/0.1847/0.6250 ms | 30104.69 ops/s; 0.1230/0.1006/0.1803/0.2581 ms | -10.52% | 24.80% |

## Latency deltas (%)

| Operation | Historical→A avg / p50 / p95 / p99 | A→B avg / p50 / p95 / p99 |
|---|---|---|
| create | -32.77% / -27.63% / -36.67% / -71.91% | -9.92% / -4.77% / -7.20% / 12.83% |
| UUID read | 6.26% / 0.82% / 1.72% / 31.15% | -3.71% / -4.45% / 0.07% / -5.87% |
| indexed read | 5.56% / 4.50% / 7.07% / -1.92% | -5.72% / -5.16% / -4.74% / 17.91% |
| update | 0.61% / -1.10% / 0.39% / 60.38% | 54.26% / 39.70% / 62.22% / 142.82% |
| delete | 10.40% / 5.40% / 0.12% / 119.98% | -19.18% / -22.69% / -2.42% / -58.70% |

## Drain, lifecycle and RSS

| Configuration | CRUD lifecycle incl. drains (s) | Peak RSS (MiB) | Create index/persistence drain (s) | Update index/persistence drain (s) | Delete index/persistence drain (s) |
|---|---:|---:|---:|---:|---:|
| Historical | 34.553 | 342.49 | 6.523 / 8.658 | 2.131 / 6.495 | 4.101 / 2.971 |
| Trial A | 32.128 | 342.13 | 4.985 / 8.841 | 2.075 / 6.275 | 3.985 / 2.559 |
| Trial B | 32.275 | 327.79 | 5.042 / 8.612 | 2.098 / 6.406 | 3.892 / 2.586 |

### Correctness and functional validation

- Both benchmark trials verified 10,000 creates, UUID reads, indexed reads, updates, deletes, persistence drain and an empty final object set.
- Focused validation passed for live definition add/change/removal, nested paths, missing values, JSON type distinctions, unsupported types/handlers, multiple errors, invalid create/update/upsert non-mutation, resulting-value validation for update operators, same-leaf concurrent updates, post-failure updates, and restoration after organization Tree eviction/reinitialization.
- Definitions remained isolated across arrays, database names and organizations. Update timestamp reconciliation passed in the focused check; the existing query-planner timestamp reconciliation test also passed.
- A temporary Node loader supplied an asynchronous test-only handler. The dispatcher awaited it before accepting a mutation; different-leaf validation overlapped while same-leaf updates serialized. No production handler or registry change was made.
- An indexed-event / `awaitIndex` smoke check passed; create and update were immediately visible to indexed queries and indexed events were observed. Existing persistence and Awareness regression tests passed as part of the suite.

### Regression suite

`npm test`: **91/95 passed, 4 failed**. Two vector query expectations in `test/query-planner.test.js` returned no matches. Two tests in `test/server-host-organization.test.js` failed in teardown because fixtures call `persistence.close()`, which is absent from the current persistence API; the current lifecycle uses `idle()`. No production files were changed. The suite was not rerun on a pre-validator checkpoint, so these are reported as suite failures, not proven regressions from this commit.

## Interpretation and limitations

- Supporting registered validation handlers without definitions (Trial A) showed mixed movement relative to the historical two-run median: throughput changes were driven by run variance and the one metadata-setup difference; this is not evidence of a reliable performance gain or regression.
- Configured validation (Trial B) increased update average latency and reduced update throughput in this single sample; create throughput improved in this sample. Each configuration ran once, so conclusions are directional only. The material cost of executing validation appears concentrated in create/update; reads and delete do not invoke the specialized validator.
- Historical measurements are from a different commit and summarized from the saved benchmark. They are not strictly equivalent to the new single-trial samples. No optimization or production correction was made.

## Artifacts

- Trial A: [crud-phases-10k-2026-12-15T17-37-10-840Z](../crud-phases-10k-2026-12-15T17-37-10-840Z/report.md)
- Trial B: [crud-phases-10k-2026-12-15T17-38-14-099Z](../crud-phases-10k-2026-12-15T17-38-14-099Z/report.md)
- Historical comparison: [indexed-event comparison](../indexed-event-10k-2026-12-15T16-50-01Z/comparison.md)
- Machine-readable combined data: `comparison.json`
