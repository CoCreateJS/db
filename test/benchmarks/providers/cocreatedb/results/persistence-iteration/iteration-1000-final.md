# CoCreate DB persistence iteration — 1k, three trials

Concurrency 4; swap verified disabled. CRUD fixture shapes and workload definitions reuse the existing lifecycle benchmark. Each CRUD category ran 1,000 requests per trial, three trials. Latency covers DB responses; persistence drain is separate. Direct persistence scenarios count one submitted leaf resource as one oplog record, independent of the number of records a CRUD request emits.

## CRUD against preserved pre-refactor baseline

| Operation | Baseline ops/sec | Current ops/sec | Change | Base avg ms | Current avg ms | Base p50 | Current p50 | Base p95 | Current p95 | Base p99 | Current p99 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| create-unique | 6336.65 | 6993.70 | 10.37% | 0.61 | 0.56 | 0.44 | 0.27 | 0.90 | 0.94 | 2.18 | 2.53 |
| update-uuid | 8373.87 | 5819.57 | -30.50% | 0.47 | 0.66 | 0.40 | 0.42 | 0.69 | 1.56 | 1.76 | 5.53 |
| delete-uuid | 14735.64 | 8627.47 | -41.45% | 0.27 | 0.46 | 0.25 | 0.27 | 0.40 | 0.81 | 1.09 | 2.58 |
| read-uuid | 19343.10 | 21755.34 | 12.47% | 0.20 | 0.18 | 0.19 | 0.17 | 0.31 | 0.26 | 0.47 | 0.42 |
| read-multiple-uuid | 2828.57 | 2916.83 | 3.12% | 1.37 | 1.33 | 1.14 | 1.14 | 2.22 | 2.21 | 4.53 | 3.56 |
| equality | 1654.14 | 1756.74 | 6.20% | 2.41 | 2.27 | 2.03 | 1.94 | 4.21 | 3.46 | 6.18 | 5.41 |
| nested-equality | 2705.58 | 2557.67 | -5.47% | 1.47 | 1.56 | 1.16 | 1.36 | 2.88 | 2.74 | 4.11 | 3.97 |

Close/reopen persistence checks passed for all seven scenarios. The baseline uses the preserved pre-refactor worktree at revision `6a44c7e`.

## Current isolated persistence workloads

Append-only pauses materialization at the first destination write. Materialization-only starts from a prebuilt incoming log. Concurrent permits append and materialization to proceed together. Pending counts distinguish incoming and processing logs. Filesystem counts include fs.promises and FileHandle operations.

| Mode | Records submitted | Records materialized | Append rec/s | Submit avg ms | Submit p95 ms | Materialize rec/s | Incoming count / bytes | Processing count / bytes | Peak RSS MiB | FS calls per trial | Completion / drain ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|
| append-only | 1000 | 1000 | 5131.88 | 0.75 | 1.43 | 1250.94 | 999 / 181602 | 1 / 178 | 72.07 | {"mkdir":3,"open":5,"handle.write":1000,"rename":1002,"writeFile":1002,"handle.read":1000,"readdir":5,"readFile":2,"unlink":1000,"handle.truncate":2} | 799.40 / 604.54 |
| materialize-only | 0 | 1000 | 0.00 | 0.00 | 0.00 | 1184.06 | 0 / 0 | 0 / 0 | 75.32 | {"mkdir":4,"writeFile":1002,"open":3,"handle.read":3000,"rename":1001,"unlink":1000,"handle.truncate":1,"readdir":5,"readFile":2} | 844.55 / 0.14 |
| concurrent | 1000 | 1000 | 4015.49 | 0.99 | 1.68 | 1350.13 | 741 / 134862 | 221 / 40098 | 71.66 | {"mkdir":3,"open":7,"handle.write":1000,"rename":1004,"writeFile":1004,"handle.read":1000,"unlink":1000,"handle.truncate":4,"readdir":5,"readFile":2} | 740.67 / 492.14 |

## Changes measured

Batch checkpointing reduced log truncation from 1,000 calls per 1,000 records to one per materialized batch. Reusing per-log FileHandles reduced open calls in the append-only workload from 2002 to 5 per 1,000 records; directory reuse reduced mkdir calls from 1,002 to 3. In the three-trial run, append-only acknowledgement averaged approximately 0.75 ms per record, and the p95 was 1.43 ms.

## Remaining regressions

UUID update and delete response throughput are lower than the preserved baseline in this matched run; nested equality is also modestly lower. These regressions were already present in the earlier pre-handle iteration snapshot, so the persistence changes here do not explain them. Their cause is not isolated in this persistence-only cycle; no CRUD or query engine changes were made. Persistence-only results for the preserved baseline are unavailable because it uses a different adapter and oplog format.

Raw trials: [JSON](iteration-1000-final.json). Earlier iteration snapshots remain beside this report.
