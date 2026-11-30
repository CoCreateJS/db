# Million-record priority/log diagnostic — partial

Two workers, one organization each, 500,000 supplied-UUID records per worker. Local persistence, size 64, batches of 1,000. Memory: harvest 75 / retain 50 / reject 85 / resume 80.

| Confirmed observation | Result |
| --- | ---: |
| Records acknowledged and indexed | 1,000,000 |
| Bulk start to index readiness | 1111.28 s |
| Index-ready throughput | 899.9 records/s total |
| Additional bulk persistence drain | 0.40 s |
| Pending index / protected persistence at drain | 0 / 0 |
| Trees harvested | 76 |
| Completed leaf-log writes | 70 |
| Capacity signals / successful request recoveries | 8 / 2 |
| Sum of worker peak RSS | 2581.0 MiB |

The saved persistence-drained checkpoint follows adapter idle, including individual-file materialization. The run then terminated with exit 137 before a final result or CRUD validation report was saved. Kernel logs confirm the host OOM killer selected the benchmark driver (PID 269389), with approximately 2,805 MiB anonymous RSS. Do not classify the overall benchmark as passed.

The driver had a recursive two-fixture cleanup path capable of scheduling very large numbers of deletions. Temporary fixture directories remained after termination. Cleanup is a likely source of the driver spike, but no stack at termination was captured. The harness now uses bounded cleanup and saves workload outcomes before cleanup.

Initial available-memory baselines were approximately 3.15 GB on this 8.22 GB host. These timings are not a controlled comparison to earlier runs with different startup headroom, thresholds or UUID handling. Supplied UUIDs exercise cross-primary existence checks.

Evidence: `phase-snapshots.json`, `partial-result.json`, `runner.log`, `kernel-oom.txt`. Both confirmed temporary database fixtures have been removed using bounded cleanup; reports remain.
