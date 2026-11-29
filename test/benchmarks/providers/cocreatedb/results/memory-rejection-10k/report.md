# Independent memory rejection validation

Memory configuration: `{ harvestAt: 75, retainAt: 50, rejectAt: 95 }`. Each run creates 10,000 records across two worker-owned organizations using generated UUIDs, with batches of 1,000. Each worker then performs 50 requests per CRUD operation. Both runs passed correctness and isolation checks. Per-worker metadata records the effective memory policy. The fixture hashes match across runs.

| Persistence | Acknowledgement seconds | Index-ready seconds | Pending persistence resources at index-ready | Peak sampled node memory | Bulk capacity retries |
| --- | ---: | ---: | ---: | ---: | ---: |
| local | 2.261 | 2.314 | 14,688 | 23.25% | 0 |
| disabled | 2.179 | 2.208 | 0 | 21.82% | 0 |

These small runs remain below rejectAt and verify the ordinary request path, not the pressure boundary or durable-ingest throughput. A single run per mode is not a statistical performance comparison. Queued storage is intentionally not drained before recording index readiness.

The previous LFU-fallback local 10K smoke recorded 2.401 seconds for acknowledgement and 2.446 seconds for index readiness; the new local values are shown above. Both use the same fixture, worker count and CRUD sample count. Their small difference is not evidence of a stable speedup or regression.

Pressure behavior is tested separately in `test/memory-admission.test.js` and the existing node-memory tests:

- At harvestAt, CRUD is admitted even when persistence is queued and no Tree is eligible.
- At rejectAt, all new CRUD receives a request-scoped capacity error before routing, independently of eligible Trees or queue completion.
- Acceptance resumes immediately below rejectAt while background harvesting may still be active.
- Already admitted CRUD, indexing and persistence complete during rejection.
- LFU continues harvesting eligible Trees and stops naturally when only protected Trees remain.
- Memory-only admission and LFU behavior are preserved; invalid rejectAt percentages are rejected at initialization.

The full suite passed 97 tests. No new rejection state, timer, recovery threshold or storage completion wait was introduced. Existing explicit limits and persistence eligibility checks are unchanged.

The benchmark client retains its existing two-second retry of bulk capacity responses, now matching `Memory capacity exceeded`; that retry timer is not part of DB. Direct organization and standalone Tree APIs remain outside the centralized db.send admission boundary.

- [Persistence enabled](local/result.json)
- [Persistence disabled](disabled/result.json)

```sh
BENCH_PERSISTENCE=local BENCH_OUTPUT_DIR=<output> node test/benchmarks/diagnostics/worker-affinity.mjs --total-records=10000 --workers=2 --crud-operations=50 --id-mode=generated
# Repeat with BENCH_PERSISTENCE=disabled
node --test test/memory-admission.test.js test/node-memory.test.js
npm test
```
