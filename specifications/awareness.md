# CRUD awareness

The server DB maintains four organization-scoped arrays in `system/awareness`:
`seeds`, `seed`, `branch`, and `leaf`. Array names match native persistence
kinds. Awareness records identify resources by kind, seed owner, and resource
UUID, and record server and worker locations. They use the ordinary DB
lifecycle. Root directory resources are intentionally excluded. Awareness also
excludes its own hierarchy and shared top-level hierarchy reads from
self-registration without a separate UUID registry or CRUD flag. Shared
hierarchy misses may use the host and durable storage fallback.
