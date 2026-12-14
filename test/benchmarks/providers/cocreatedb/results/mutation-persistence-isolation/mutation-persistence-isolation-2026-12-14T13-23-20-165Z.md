# Update and delete persistence isolation

Source revision: `8b349096acf38c2ffe489d9426d0ba412c2068e5`; fixture: lifecycle v3; requests per scenario: 1000; concurrency: 4; trials: 3 (median); swap disabled. Dataset creation and persistence settling happen outside the timed request interval. Update and delete begin with the same resident dataset in every mode.

- `disabled`: DB persistence adapter disabled; indexing remains active.
- `append-only`: normal oplog adapter; destination writes/unlinks paused during the measured operation and index/appends, then released for close and correctness verification.
- `full`: normal oplog append and background materialization.

Request latency ends at the DB response. Index drain, append settlement, materialization and close drain are measured separately. Filesystem columns show request response, post-response index/append, and close/drain windows. Post-response operations may include materialization in full mode. Each result verifies mutated/deleted data; enabled modes also reopen the DB for persisted-state checks. Fixture hashes match across all modes for each scenario.

| Operation | Mode | Ops/s | Avg ms | p50 ms | p95 ms | p99 ms | Index drain ms | Oplog append span ms | Append request avg ms | Materialization ms | Close drain ms | Total completion ms | Peak RSS MiB | Response FS calls | Index/append FS calls | Close/drain FS calls |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|---|
| update-uuid | disabled | 8107.69 | 0.49 | 0.37 | 1.08 | 2.88 | 71.47 | 0.00 | 0.00 | 0.00 | 1.06 | 188.35 | 113.78 | {} | {} | {} |
| update-uuid | append-only | 9079.58 | 0.44 | 0.38 | 0.78 | 1.53 | 63.76 | 169.10 | 104.73 | 650.62 | 652.11 | 826.01 | 142.60 | {} | {"handle.write":1063,"mkdir":1,"open":2} | {"handle.read":1031,"handle.truncate":9,"rename":1032,"unlink":1063,"writeFile":1032} |
| update-uuid | full | 6559.67 | 0.61 | 0.43 | 1.53 | 2.89 | 92.77 | 190.16 | 119.77 | 857.38 | 485.44 | 729.56 | 148.99 | {} | {"handle.write":1063,"mkdir":1,"open":2} | {"handle.read":680,"handle.truncate":7,"rename":680,"unlink":680,"writeFile":680} |
| delete-uuid | disabled | 17402.88 | 0.23 | 0.19 | 0.33 | 1.93 | 164.61 | 0.00 | 0.00 | 0.00 | 1.27 | 221.74 | 129.02 | {} | {} | {} |
| delete-uuid | append-only | 14889.31 | 0.26 | 0.22 | 0.43 | 1.41 | 157.81 | 235.37 | 146.83 | 274.34 | 275.56 | 498.61 | 148.55 | {} | {"handle.write":1515,"mkdir":1,"open":2} | {"handle.read":17,"handle.truncate":12,"rename":18,"unlink":1515,"writeFile":18} |
| delete-uuid | full | 15855.56 | 0.25 | 0.20 | 0.40 | 0.80 | 150.94 | 244.46 | 145.10 | 298.54 | 53.41 | 268.57 | 149.43 | {} | {"handle.write":1515,"mkdir":1,"open":2} | {"handle.truncate":3,"unlink":325} |

Total completion includes response workload, index drain and persistence close drain. Append-only materialization timing begins after the deliberate pause is released; full mode measures from the first destination write through the final destination write. Handle-level one-byte writes to oplog files are counted as invalidation writes. Raw trial measurements and file operation totals are in [JSON](mutation-persistence-isolation-2026-12-14T13-23-20-165Z.json).
