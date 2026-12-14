# Update and delete persistence isolation

Source revision: `8b349096acf38c2ffe489d9426d0ba412c2068e5`; fixture: lifecycle v3; requests per scenario: 1000; concurrency: 4; trials: 3 (median); swap disabled. Dataset creation and persistence settling happen outside the timed request interval. Update and delete begin with the same resident dataset in every mode.

- `disabled`: DB persistence adapter disabled; indexing remains active.
- `append-only`: normal oplog adapter; destination writes/unlinks paused during the measured operation and index/appends, then released for close and correctness verification.
- `full`: normal oplog append and background materialization.

Request latency ends at the DB response. Index drain, append settlement, materialization and close drain are measured separately. Filesystem call columns show timed operation phase and close/drain phase. Each result verifies the mutated/deleted records; enabled modes also reopen the DB for persisted-state checks. Fixture hashes match across all modes for each scenario.

| Operation | Mode | Ops/s | Avg ms | p50 ms | p95 ms | p99 ms | Index drain ms | Oplog append span ms | Append request avg ms | Materialization ms | Close drain ms | Total completion ms | Peak RSS MiB | Operation filesystem calls | Drain filesystem calls |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|
| update-uuid | disabled | 9296.10 | 0.43 | 0.38 | 0.67 | 2.72 | 78.38 | 0.00 | 0.00 | 0.00 | 1.32 | 187.28 | 117.24 | {} | {} |
| update-uuid | append-only | 8838.99 | 0.45 | 0.39 | 0.86 | 1.63 | 61.61 | 167.32 | 101.34 | 655.48 | 656.97 | 842.20 | 149.11 | {} | {"rename":1032,"unlink":1063,"writeFile":1032} |
| update-uuid | full | 9127.22 | 0.43 | 0.39 | 0.71 | 1.76 | 63.37 | 165.12 | 99.19 | 696.34 | 459.55 | 636.57 | 147.75 | {} | {"rename":737,"unlink":738,"writeFile":737} |
| delete-uuid | disabled | 16489.39 | 0.24 | 0.20 | 0.33 | 1.22 | 164.77 | 0.00 | 0.00 | 0.00 | 1.18 | 228.04 | 130.13 | {} | {} |
| delete-uuid | append-only | 15325.67 | 0.26 | 0.22 | 0.44 | 0.67 | 154.95 | 229.45 | 138.14 | 280.93 | 282.34 | 502.72 | 151.86 | {} | {"rename":18,"unlink":1515,"writeFile":18} |
| delete-uuid | full | 15436.80 | 0.26 | 0.21 | 0.41 | 0.67 | 154.84 | 228.11 | 139.90 | 291.85 | 69.81 | 291.41 | 147.79 | {} | {"unlink":395} |

Total completion includes response workload, index drain and persistence close drain. Append-only materialization timing begins after the deliberate pause is released; full mode measures from the first destination write through the final destination write. Raw trial measurements and file operation totals are in [JSON](mutation-persistence-isolation-2026-12-14T13-20-30-661Z.json).
