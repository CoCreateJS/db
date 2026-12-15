# CoCreateDB CRUD benchmark baseline

Three 100K, two-organization, local-disk request/response runs are retained.

| Run on Dec 1, 2026 (UTC) | Report | Raw JSON |
| --- | --- | --- |
| 16:38:25 (baseline) | [Report](request-response-crud-local-disk-generated-id-100000-2x-2026-12-01T16-38-25-966Z/report.md) | [JSON](request-response-crud-local-disk-generated-id-100000-2x-2026-12-01T16-38-25-966Z/result.json) |
| 18:00:15 | [Report](request-response-crud-local-disk-generated-id-100000-2x-2026-12-01T18-00-15-799Z/report.md) | [JSON](request-response-crud-local-disk-generated-id-100000-2x-2026-12-01T18-00-15-799Z/result.json) |
| 18:10:49 | [Report](request-response-crud-local-disk-generated-id-100000-2x-2026-12-01T18-10-49-420Z/report.md) | [JSON](request-response-crud-local-disk-generated-id-100000-2x-2026-12-01T18-10-49-420Z/result.json) |

Each run uses 50,000 records per organization, the two fixed test organization IDs,
DB-generated object UUIDs and `_id` values, and local Disk persistence. Each
process times its own direct `db.execute()` calls; the measured request path has no
IPC. The fixture covers create, read, update, and delete.

## 10K independent CRUD phase baseline

The latest `e8c8800` checkpoint has a separate three-trial run for 10,000
requests in each CRUD phase, using one fresh database per trial, concurrency 4,
Tree size 64, and local filesystem persistence. Indexing and persistence drain
between mutation phases. See the [report](crud-phases-10k-2026-12-15T16-10-09-531Z/report.md),
[median summary](crud-phases-10k-2026-12-15T16-10-09-531Z/summary.json), and the
[reusable runner](../../diagnostics/crud-phases.mjs).

The follow-up indexed-event comparison reused that baseline and ran two fresh
trials each on `c849e524` with and without `awaitIndex`:
[comparison report](indexed-event-10k-2026-12-15T16-50-01Z/comparison.md),
[comparison data](indexed-event-10k-2026-12-15T16-50-01Z/comparison.json).
