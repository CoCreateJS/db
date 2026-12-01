# Current CoCreateDB benchmark baseline

The benchmark results directory has been reset. The sole retained result is the
latest 100K request/response run with two organizations and local Disk enabled:

- [Report](results/request-response-crud-local-disk-generated-id-100000-2x-2026-12-01T03-37-35-108Z/report.md)
- [Raw JSON](results/request-response-crud-local-disk-generated-id-100000-2x-2026-12-01T03-37-35-108Z/result.json)

This is the starting point for future comparisons. It records 50,000 records per
organization, all four CRUD operations, DB-generated object IDs, and direct
request/response timing inside each standalone process. Persistence draining is
reported separately from request timing.
