# Update and delete persistence isolation

Source commit: `8b349096acf38c2ffe489d9426d0ba412c2068e5`; staged production persistence blob: `294debdc48bee0b6376477cb2582decf71a4d85c`. The same worktree source was used for all modes; fixture: lifecycle v3; requests per scenario: 1000; concurrency: 4; trials: 5 (median); swap disabled. Dataset creation and persistence settling happen outside the timed request interval. Update and delete begin with the same resident dataset in every mode.

- `disabled`: DB persistence adapter disabled; indexing remains active.
- `append-only`: normal oplog adapter; destination writes/unlinks paused during the measured operation and index/appends, then released for close and correctness verification.
- `full`: normal oplog append and background materialization.

Request latency ends at the DB response. Index drain, append settlement, materialization and close drain are measured separately. Filesystem columns show request response, post-response index/append, and close/drain windows. Post-response operations may include materialization in full mode. Each result verifies mutated/deleted data; enabled modes also reopen the DB for persisted-state checks. Fixture hashes match across all modes for each scenario.

## Findings

The earlier rapid comparison reported current update throughput at 6,287 ops/s and delete at 8,281 ops/s, versus baseline 7,894 and 14,751. With the same current source and workload but prepopulation persistence settled before timing, full persistence measured 9,082 update ops/s and 15,370 delete ops/s. That earlier regression is not reproduced. The earlier runner waited for index work after seeding but did not wait for background seed materialization, so setup I/O overlapped the timed mutations; this is the leading explanation for the earlier result.

The five-trial mode measurements still have wide host-level variation (update trial rates ranged 2,903–9,867 ops/s; delete ranged 4,851–17,860 across modes). Disabled, append-only, and full modes therefore do not establish a stable ordering or a repeatable response penalty from persistence. Response-phase filesystem calls were zero. Oplog append created 1,063 records for update and 1,515 for delete; the one-byte invalidation counter stayed at zero because each UUID is mutated only once. This workload does not exercise repeated same-UUID oplog invalidation.

Index drain remained measurable after the fast response: medians were 60.9 ms for full update and 154.7 ms for full delete. Append spans were 167.5 ms and 238.9 ms, while full materialization overlapped requests and close; no evidence isolates index maintenance or append work as the source of the previous response regression. The results point to measurement contamination plus substantial short-run noise, not a confirmed production CRUD regression.

| Operation | Mode | Ops/s | Avg ms | p50 ms | p95 ms | p99 ms | Index drain ms | Oplog append span ms | Append request avg ms | Materialization ms | Close drain ms | Total completion ms | Peak RSS MiB | Response FS calls | Index/append FS calls | Close/drain FS calls |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|---|
| update-uuid | disabled | 6771.28 | 0.58 | 0.40 | 1.80 | 3.63 | 87.37 | 0.00 | 0.00 | 0.00 | 1.33 | 236.26 | 114.55 | {} | {} | {} |
| update-uuid | append-only | 8941.24 | 0.44 | 0.38 | 0.78 | 1.77 | 66.74 | 178.30 | 110.75 | 741.67 | 743.09 | 914.25 | 142.74 | {} | {"handle.invalidationWrite":0,"handle.write":1063,"mkdir":1,"open":2} | {"handle.read":1031,"handle.truncate":9,"rename":1032,"unlink":1063,"writeFile":1032} |
| update-uuid | full | 9082.32 | 0.44 | 0.38 | 0.70 | 1.49 | 60.91 | 167.49 | 103.15 | 689.30 | 477.03 | 644.49 | 143.60 | {} | {"handle.invalidationWrite":0,"handle.write":1063,"mkdir":1,"open":2} | {"handle.read":727,"handle.truncate":7,"rename":728,"unlink":728,"writeFile":727} |
| delete-uuid | disabled | 16687.30 | 0.24 | 0.20 | 0.34 | 2.03 | 192.94 | 0.00 | 0.00 | 0.00 | 1.21 | 255.45 | 127.68 | {} | {} | {} |
| delete-uuid | append-only | 10405.53 | 0.38 | 0.24 | 0.56 | 4.43 | 168.57 | 232.05 | 142.37 | 270.76 | 271.94 | 536.61 | 147.94 | {} | {"handle.invalidationWrite":0,"handle.write":1515,"mkdir":1,"open":2} | {"handle.read":17,"handle.truncate":12,"rename":18,"unlink":1515,"writeFile":18} |
| delete-uuid | full | 15369.79 | 0.26 | 0.22 | 0.45 | 1.22 | 154.72 | 238.90 | 145.69 | 314.67 | 63.87 | 301.61 | 150.96 | {} | {"handle.invalidationWrite":0,"handle.write":1515,"mkdir":1,"open":2} | {"handle.truncate":4,"unlink":378} |

Total completion includes response workload, index drain and persistence close drain. Append-only materialization timing begins after the deliberate pause is released; full mode measures from the first destination write through the final destination write. Handle-level one-byte writes to oplog files are counted as invalidation writes. Raw trial measurements and file operation totals are in [JSON](mutation-persistence-isolation-2026-12-14T13-25-54-047Z.json).
