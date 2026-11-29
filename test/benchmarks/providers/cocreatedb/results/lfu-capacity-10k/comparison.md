# LFU capacity fallback validation

Matched 10,000-record runs, two worker-owned organizations, generated UUIDs, local CoCreate Disk persistence, 50 requests per CRUD operation per worker. Both passed ingestion, read, update/delete isolation and index checks. Fixture hashes match. Source fingerprints in the raw reports identify the before/after production versions.

| Version | Bulk acknowledgement seconds | Index-ready seconds | Pending resources at index-ready | Peak sampled node pressure |
| --- | ---: | ---: | ---: | ---: |
| Before | 2.369 | 2.415 | 14,798 | 23.92% |
| After | 2.401 | 2.446 | 14,486 | 24.27% |

The acknowledgement difference was about 1.3% in this single small before/after pair. This is a smoke comparison, not a statistically reliable performance estimate. Both runs remained below the 75% default pressure threshold; they measure the ordinary request path, not admission under pressure. Storage was still queued at completion; these are not durable throughput measurements.

The regression suite separately injects configured pressure with a held persistence writer. It verifies queue protection, rejection before mutation, continuing reads/updates/deletes and indexing, LFU eligibility/order, acceptance after queue completion without a fresh pressure sample, high-threshold-only admission (independent of background harvesting hysteresis), and unchanged memory-only admission/harvesting. The complete suite passed 95 tests.

Capacity admission applies to DB.send create/upsert requests. Upsert is conservatively considered capable of creating data. One eligible whole Tree reclaimed allows a request; there is no byte-budget reservation or guarantee of immediate GC/RSS reduction. Direct organization and standalone Tree execution remain host-controlled. No rejection latch, new pressure threshold, recovery timer, or persistence completion subscription was added.

- [Before result](before-local/result.json)
- [After result](after-local/result.json)

```sh
BENCH_PERSISTENCE=local BENCH_OUTPUT_DIR=<output> node test/benchmarks/diagnostics/worker-affinity.mjs --total-records=10000 --workers=2 --crud-operations=50 --id-mode=generated
node --test test/capacity-fallback.test.js
npm test
```
