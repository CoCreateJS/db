# CoCreateDB CRUD benchmark baseline

The retained starting point is the latest 100K, two-organization, local-disk
request/response run:

- [Report](request-response-crud-local-disk-generated-id-100000-2x-2026-12-01T16-23-50-624Z/report.md)
- [Raw JSON](request-response-crud-local-disk-generated-id-100000-2x-2026-12-01T16-23-50-624Z/result.json)

It uses 50,000 records per organization, the two fixed test organization IDs,
DB-generated object UUIDs and `_id` values, and local Disk persistence. Each
process times its own direct `db.send()` calls; the measured request path has no
IPC. The fixture covers create, read, update, and delete.
