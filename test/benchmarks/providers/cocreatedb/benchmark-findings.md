# Current CoCreateDB benchmark baseline

The baseline is the 16:38 UTC 100K request/response run with two organizations
and local Disk enabled:

- [Report](results/request-response-crud-local-disk-generated-id-100000-2x-2026-12-01T16-38-25-966Z/report.md)
- [Raw JSON](results/request-response-crud-local-disk-generated-id-100000-2x-2026-12-01T16-38-25-966Z/result.json)

This is the starting point for future comparisons. It records 50,000 records per
organization, all four CRUD operations, DB-generated object IDs, and direct
request/response timing inside each standalone process. Persistence draining is
reported separately from request timing.

See the [result catalog](results/README.md) for the later comparison runs.
