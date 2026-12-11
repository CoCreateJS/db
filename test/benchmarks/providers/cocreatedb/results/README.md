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
