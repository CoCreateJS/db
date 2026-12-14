# CoCreateDB benchmarks

The current retained CRUD baseline is the 100K, two-organization, local-disk
request/response run from 16:38 UTC. The result catalog also lists the two
later runs retained for comparison.

- [Current benchmark result catalog](results/README.md)
- [Markdown report](results/request-response-crud-local-disk-generated-id-100000-2x-2026-12-01T16-38-25-966Z/report.md)
- [Raw JSON](results/request-response-crud-local-disk-generated-id-100000-2x-2026-12-01T16-38-25-966Z/result.json)
- [Request/response benchmark fixture](../../diagnostics/request-response.mjs)

This run uses two standalone DB processes and two fixed organization IDs, with
50,000 records per organization. The DB generates object UUIDs; fixture `_id` values are ordinary application data.
Each process times direct local `db.execute()` calls without IPC in the measured
path. The fixture runs create, read, update, and delete with local Disk
persistence.
