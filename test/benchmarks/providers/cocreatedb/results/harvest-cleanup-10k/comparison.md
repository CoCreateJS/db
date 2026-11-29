# Harvesting cleanup validation

The fixed startup available-memory baseline and DB defaults `{ harvestAt: 75, retainAt: 50, rejectAt: 85, resumeAt: 80 }` are preserved. Limited LFU selection now scans live eligible Trees for the minimum weight with UUID tie-breaking instead of building/sorting status snapshots. Unlimited explicit harvesting removes all eligible Trees in one pass. Active operations, indexing and persistence queue eligibility remain unchanged.

Engine harvest payload serialization, leaf/branch traversal for benchmarking, reload timers, read-size tracking and hooks were removed. The worker benchmark's corresponding UUID/size correlation maps, callbacks, recovery metrics and report sections were also removed. Ordinary request timing and external resource/storage counters remain in the harness. Historical results are preserved.

Both matched local-persistence runs passed: 10,000 base records, two worker-owned organizations, generated UUIDs, batches of 1,000 and 50 requests per CRUD operation per worker. Fixture hashes match. The existing benchmark driver overrides admission thresholds to rejectAt 80 / resumeAt 75 in both runs; those benchmark settings are separate from the unchanged DB defaults and are recorded in each result.

| Version | Bulk acknowledgement seconds | Index-ready seconds | Pending persistence resources at index-ready | Peak sampled host utilization |
| --- | ---: | ---: | ---: | ---: |
| Before | 2.434 | 2.487 | 14,786 | 65.41% |
| After | 2.460 | 2.501 | 14,937 | 65.88% |

These small runs remain below the harvesting thresholds. They validate the ordinary lifecycle and the simplified benchmark runner; they do not measure the speed of harvesting under pressure. A single small before/after pair is not a stable performance estimate. Index readiness does not imply persistence has drained.

The full suite passed 104 tests. Added regressions cover direct global LFU selection and UUID ties, active/queued protection, organization scoping, explicit UUID targets, limits, removal without leaf traversal or status snapshots, and a single eligibility scan per Tree during unlimited harvesting. Existing node-pressure, CRUD, persistence and hydration tests also pass.

- [Before raw result](before-local/result.json)
- [After raw result](after-local/result.json)

```sh
BENCH_PERSISTENCE=local BENCH_OUTPUT_DIR=<output> node test/benchmarks/diagnostics/worker-affinity.mjs --total-records=10000 --workers=2 --crud-operations=50 --id-mode=generated
node --test test/harvesting.test.js test/node-memory.test.js test/primary-trees.test.js
npm test
```
