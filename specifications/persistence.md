# Persistence

DB owns CRUD, query planning, indexes, root/branch generation, memory weights and
Tree eviction. Persistence owns operation logs, local files, invalidation,
materialization, awareness discovery and optional external targets. Their resource
boundary is one call:

```js
await persistence.execute({
    operation: 'write', // read, write, delete, has, list, clear, invalidate
    kind: 'leaf',       // roots, root, branch, leaf; directory for clear
    organizationId,
    root,
    uuid,
    path,               // configured storage scope
    data                // serialized contents for write
})
```

The engine exposes only `execute()` and `idle()`. Its log Maps, operation
records, generations and provider clients are private. DB cannot inspect queue
membership, ask for pending resource data, or issue persistence harvesting.
`idle()` drains currently accepted persistence and storage work; it does not
disable later operations.

## Operation logs and recovery

Each root and worker has incoming, process and stage logs. Writes and
deletes snapshot their payload into the incoming log before `execute` acknowledges
the handoff. When a primary is idle, incoming rotates to processing. New requests
append to the new incoming log while processing continues. The processing log is
consumed backward and completed tail records are truncated. Each record has an
invalidation marker, metadata length and payload length. A per-primary latest
resource index points to the newest valid record; it is not a DB-visible queue.

Appending a newer operation marks its previous record invalid. Materialization
checks record identity before removing the latest index entry, so completing an
older record cannot discard a newer incoming operation. Reads check the latest
valid operation log record before disk, and delete records mask older files.
Startup discovers log directories and replays valid records sequentially, without rebuilding runtime Maps or arrays. Within a worker, replay follows process, stage, incoming order. Completed files are truncated after replay. Legacy flat worker logs are also discovered. Cross-worker ordering and concurrent startup ownership remain unverified. `idle()` drains accepted local log work and external storage tasks. A process
crash can lose an operation that had not reached the filesystem; memory
acknowledgement is not a durability guarantee.

## Memory independence

Leaf mutations submit serialized writes or deletes directly through `execute`.
Index reconciliation remains asynchronous and submits completed branch and root
changes through the same interface. A Tree remains resident while its active
operations or pending index work require it. After persistence accepts the
resources and Tree work completes, eviction does not wait for materialization.
Cold reads use the log before the filesystem and hydrate only the needed resources.

Leaf and structural submissions are not an atomic transaction. An interruption
between them can leave indexes inconsistent with persisted leaves. Recovery
across that boundary requires validation; replay of resource records alone does
not establish index consistency.

The filesystem layout is derived from logical identities and configured scope:

- `<organization>/roots.json` stores organization root definitions.
- `<organization>/<root>/root.json` stores a primary Tree's root references.
- `<organization>/<root>/branch/<uuid>.json` stores index branches.
- `<organization>/<root>/leaf/<hex-uuid>.json` stores leaf documents.
- `<organization>/<root>/log/<worker>/incoming`, `process` and `stage` hold pending operations.
- `<organization>/<root>/log/error` archives failed records. Organization roots configuration has its own organization-level log directory.

Existing files in older layouts are not migrated automatically.

## Mutation ownership

The DB forwards optional `serverId` and `workerId` unchanged. Persistence applies
these ownership rules to both writes and deletes:

| Origin | Invalidate prior pending work | Local persistence | External persistence |
|---|---:|---:|---:|
| Neither ID | Yes | Yes | Yes |
| `workerId` only | Yes | No | No |
| `serverId` present | Yes | Yes | No |
| Both IDs | Yes | Yes | No |

Index changes are computed locally from each incoming mutation. Branch identities
may be shared across workers; DB does not generate origin identifiers or perform
origin detection.

## Retrieval and external targets

For resource reads, the engine checks local operation logs, then local files,
known awareness peers, hostname routing and generic external targets. A remote
response is cached only if a second atomic local check still finds no newer log
operation or file. This prevents delayed remote contents from replacing local
updates or deletes. Awareness requests are tagged to prevent recursive discovery.

`getStorages(payload)` supplies external storages; its default result is an empty
array. A storage implements `execute(payload)`. `getTargets` is not supported.
External writes are scheduled only
after a local file write or delete has completed. For writes, the engine rereads
the confirmed local bytes before sending the payload. No provider-specific target
or legacy Bucket stage is part of this package.

## CRUD and lifecycle guarantees

Native leaf creation (including creating upserts) fills missing `created.on` and `created.by` before indexing. Actual leaf mutations stamp `updated.on` and resolve `updated.by` in the same mutation; no-op updates do not stamp. Actor precedence is `by`, `userId`, `clientId`, `serverId`; without an actor, `by` is omitted. Timestamps generated by DB are Unix milliseconds. Hydration and raw persistence transfers do not stamp metadata.

Leaf mutation responses do not await persistence acceptance, index completion,
filesystem materialization or external storage. Outstanding leaf submissions
are observed by index drain before structural submission. Persistence takes
ownership of serialized bytes at handoff. `idle()`
waits for accepted local and external work; it cannot make previously acknowledged
operations crash-durable before the oplog append completes. To drain the complete
DB pipeline, first await `db.trees.close()` and then `db.persistence.idle()`.
An asynchronous leaf handoff failure is recorded by the index manager and
reported through its drain/lifecycle error path; it does not roll back an
acknowledged in-memory mutation or make resource writes transactional.

The browser client uses its IndexedDB implementation and does not import the
Node-only oplog engine. Shared Tree and indexing code have no persistence queue or
filesystem imports.

## Explicit resource transfers

```js
await db.execute({ execute: 'db.persistence.export', organizationId, root, storage, server })
await db.execute({ execute: 'db.persistence.import', organizationId, root, server })
await db.execute({ execute: 'db.persistence.sync', organizationId, root, storage, server })
```

Organization and root selectors accept strings or arrays. Omitting root enumerates materialized roots. Organization selection is currently required. Transfers iterate roots configuration, root metadata, branches and leaves; logs are excluded. Export reads and writes one resource at a time; import lists and reads the source and submits local writes. Remote servers receive ordinary persistence list/read/write requests. No transfer is automatically invoked. The count measures transferred or accepted resources, not crash durability. Global enumeration, selector resolution, authorization, snapshot consistency, multi-source conflicts and resident state reconciliation require integration verification.

Terminal oplog failures are reported and disable automatic harvesting through the live harvest.enabled policy. Capacity remains independent. Error archive recovery is not automatic. Fault-injection verification is pending.

### Explicit synchronization

The smallest selectable transfer unit is a complete root: its configuration, branches and leaves. Omitting the root selector selects all roots in the organization; a UUID or array of UUIDs selects complete roots. The organization roots configuration is also transferred. Sync uses the shared physical-resource traversal with the union of local and destination resource identifiers and the existing transfer destination selectors. Resources missing on either side are copied to that side; identical resources require no writes. Differing leaf JSON objects are recursively merged, with newer effective timestamps (valid `updated.on`, otherwise valid `created.on`) taking precedence for conflicting fields and arrays replaced rather than combined. A valid timestamp takes precedence over a missing timestamp; equal or both missing timestamps favor local content. Absence of both valid timestamps on an existing resource is reported with organization ID, UUID, resource kind and affected sides. Only changed sides are written. Native roots, root and branch resources use the same timestamp precedence but select the complete newer serialized resource rather than merging fields. New structural resources establish created.on and native structural mutations establish updated.on; hydration preserves stored metadata. Organization roots are serialized as { created, updated, roots }, with root definitions nested under roots. Sync does not rebuild indexes or guarantee a consistent root snapshot when independently modified copies diverge. Validate root integrity before using reconciled data.

Sync does not propagate deletions or run automatically. A previously deleted resource may be recreated if it exists on either side. The returned count measures existing resources visited per destination, not the number of writes or their durability. Local writes use the existing cache-write path. Structural resource consistency, timestamp coverage, resident state visibility and multi-destination reconciliation remain subject to integration verification. Sync is not a transactional snapshot or a replacement for replication. Callers must coordinate quiescence on both sides, drain deferred indexing and persistence before enumeration, await persistence after writes, and ensure resident trees do not retain stale state. Partial root selection still transfers the organization-wide roots configuration; unrelated definitions and independently modified indexes require validation before use. Multiple destinations are processed sequentially, not as a single convergent transaction.
