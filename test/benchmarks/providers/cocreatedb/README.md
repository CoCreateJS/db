# CoCreateDB benchmarks

The current retained CRUD baseline is the 100K, two-organization, local-disk
request/response run. Older result artifacts were cleared to establish this
starting point.

- [Current benchmark result catalog](results/README.md)
- [Markdown report](results/request-response-crud-local-disk-generated-id-100000-2x-2026-12-01T16-23-50-624Z/report.md)
- [Raw JSON](results/request-response-crud-local-disk-generated-id-100000-2x-2026-12-01T16-23-50-624Z/result.json)
- [Request/response benchmark fixture](../../diagnostics/request-response.mjs)

This run uses two standalone DB processes and two fixed organization IDs, with
50,000 records per organization. The DB generates object UUIDs and `_id` values.
Each process times direct local `db.send()` calls without IPC in the measured
path. The fixture runs create, read, update, and delete with local Disk
persistence.
