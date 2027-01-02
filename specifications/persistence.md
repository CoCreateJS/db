# Persistence

DB owns CRUD, query planning, indexes, Root/Branch generation, memory weights and
Tree eviction. Persistence owns operation logs, local files, invalidation,
materialization, native Awareness registration, peer-acquisition requests and
optional external targets. Send owns canonical Awareness query construction and
destination resolution. Their resource boundary is one call:

```js
await persistence.execute({
    operation: 'write', // read, write, delete, has, list, clear, invalidate
    kind: 'leaf',       // sprouts, sprout, root, branch, leaf; organization is a list scope
    organizationId,
    seed,               // owning Sprout UUID used by persistence bookkeeping
    seeds,              // contiguous named storage/database/array scope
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

Each named Tree Sprout and worker has incoming, process and stage logs. Writes and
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

Indexing serializes leaf, branch and Root changes into `execute` requests. The
persistence engine snapshots write bytes at handoff, so DB can evict a Tree while
the request is being appended, awaiting processing, materialized or already on
disk. Cold reads use the log before the filesystem and hydrate only the needed
Tree resources. DB eviction does not inspect persistence state or wait for I/O.

The filesystem layout is derived from logical identities and configured scope.
These persistence addresses are separate from the canonical Awareness query
address:

- `<organization>/sprouts.json` stores organization Seed definitions.
- `<organization>/<storage>/<database>/<array>/sprout.json` stores named Tree metadata and index references.
- `<organization>/<storage>/<database>/<array>/roots/<encoded-field-path>/<id>.json` stores field Root resources.
- `<organization>/<storage>/<database>/<array>/branches/<encoded-field-path>/<id>.json` stores field Branch resources.
- `<organization>/<storage>/<database>/<array>/leaves/<encoded-uuid>.json` stores Leaf documents.
- `<organization>/<storage>/<database>/<array>/binary/<encoded-uuid>` stores an internal opaque binary resource as raw bytes.
- `<organization>/<storage>/<database>/<array>/log/<worker>/incoming`, `process` and `stage` hold pending operations.
- `<organization>/<storage>/<database>/<array>/log/error` archives failed records. Organization Seed configuration has its own organization-level log directory.

Browser IndexedDB configuration migrates the former `roots` key to `seeds` and preserves its UUIDs. Canonical files from the former `roots.json`, `<tree>/root.json` and `rootBranch` layout are not migrated automatically. Oplog recovery translates legacy queued owner fields and resource kinds, but it does not move or rewrite existing files. Persistence descriptors use `sprouts` for organization Seed definitions, `sprout` for a named Tree, `root`, `branch`, or `leaf` for its resources, and `binary` for an internal raw-byte resource. Binary descriptors require the complete organization, storage, database and array scope plus the independent binary UUID. Binary resources use the existing Disk operation log and materialization path; they are not exposed by the public persistence dispatcher or included in transfer and external-storage publishing. Logical ownership by a Leaf is not represented in the physical path. These descriptor fields and physical paths are not Awareness registration properties.

## Binary input ownership

Callers must keep submitted binary bytes stable until the persistence operation settles. Successful acceptance is distinct from complete physical resource materialization: after successful acceptance, later caller mutations must not affect the accepted operation-log record or the final resource. This describes ownership of accepted input and does not add a durability guarantee.

Raw binary reads may include optional `position` and `length` byte offsets with
`bytes: true`. Position defaults to zero and omitted length selects the remaining
bytes. Both supplied values must be non-negative safe integers; reads clamp to
the resource end, and a range beyond the end returns an empty byte view. A
missing resource remains missing, including for a zero-length range. Reads with
neither range property retain the existing full-resource behavior. The Disk
provider reads only the selected bytes from pending operation-log payloads and
materialized files. External providers receive the optional fields through the
existing `execute(request)` interface and must return the selected byte range
themselves to provide bounded I/O; DB does not detect provider support or claim
that an external provider which ignores these fields avoids a full read.

## Mutation ownership

The DB forwards optional `serverId` and `workerId` unchanged. Persistence applies
these ownership rules to both writes and deletes:

| Origin | Invalidate prior pending work | Local persistence | External persistence |
|---|---:|---:|---:|
| Neither ID | Yes | Yes | Yes |
| `workerId` only | Yes | No | No |
| `serverId` present | Yes | Yes | No |
| Both IDs | Yes | Yes | No |

Index changes are computed locally from each incoming mutation. Root and Branch
UUIDs identify persisted resources: mutations update their contents without
replacing the resource identity. Root identity remains stable across index splits,
collapses and empty states. An indexed field retains a Root and at least one
Branch while the index exists; an empty terminal Branch remains available for
reuse. Additional obsolete empty pages may be cleaned up in a separate lifecycle.
Branch identities may be shared across workers; DB does not generate origin
identifiers or perform origin detection.

## Retrieval and external targets

For resource reads, the engine checks local operation logs, then local files,
asks `server.send.getAwareness({ organizationId, ...resourceAddress })` for
canonical native holders, then tries hostname routing and generic external
targets. `resourceAddress` contains only applicable logical `storage`,
`database`, `array`, and Leaf `object` UUID fields. The subsequent acquisition
uses the persistence descriptor (`kind`, owning Sprout `seed` UUID, resource
UUID, and applicable named `seeds`/path properties); that descriptor is not sent as the Awareness query
contract. Peer acquisition is marked `localOnly` at the receiving persistence
boundary to prevent another remote acquisition attempt. A remote response is
cached only if a second atomic local check still finds no newer log
operation or file. This prevents delayed remote contents from replacing local
updates or deletes. The follow-up persistence request uses `localOnly` to prevent
recursive remote acquisition; it is not an Awareness selector or discovery field.

The public `db.persistence.storage.execute(request)` function is the single
replaceable external execution point. It is undefined until assigned; when
present, DB resolves its current value for every applicable request. External
cold reads reach it only after local disk and Awareness retrieval miss.
Accepted resource writes and deletes reach it asynchronously after local
persistence handoff; writes include the confirmed local bytes. With no function
assigned, DB uses local persistence only. DB does not select or iterate external
destinations.

## CRUD and lifecycle guarantees

Native leaf creation (including creating upserts) fills missing `created.on` and `created.by` before indexing. Actual leaf mutations stamp `updated.on` and resolve `updated.by` in the same mutation; no-op updates do not stamp. Actor precedence is `by`, `userId`, `clientId`, `serverId`; without an actor, `by` is omitted. Timestamps generated by DB are Unix milliseconds. Hydration and raw persistence transfers do not stamp metadata.

In-memory CRUD responses do not wait for filesystem materialization or external
storage. Persistence takes ownership of serialized bytes at handoff. `idle()`
waits for accepted local and external work; it cannot make previously acknowledged
operations crash-durable before the oplog append completes. To drain the complete
DB pipeline, first await `db.trees.close()` and then `db.persistence.idle()`.
Persistence errors are
reported by the persistence engine and do not turn accepted in-memory mutations
into synchronous filesystem transactions.

The browser client uses its IndexedDB implementation and does not import the
Node-only oplog engine. Shared Tree and indexing code have no persistence queue or
filesystem imports.

## Explicit resource transfers

```js
await db.execute({ execute: 'db.persistence.export', storage, server })
await db.execute({ execute: 'db.persistence.export', organizationId, storage, server })
await db.execute({ execute: 'db.persistence.import', storage, server })
await db.execute({ execute: 'db.persistence.import', organizationId, storage, server })
await db.execute({ execute: 'db.persistence.sync', organizationId, seed, storage, server })
```

Import and export have two scopes: omitting `organizationId` selects all organizations in the DB, and a non-empty `organizationId` selects exactly one organization. A `seed` selector is not accepted by import or export. The `storage` selector is preserved in native requests for the assigned execution function to interpret. The `server` selector continues to address remote persistence endpoints through the existing server transport. Sync retains its separate optional Seed selector. Transfers include the organization Sprouts resource, Tree Sprouts, Root directories, branches and leaves; operation logs, Awareness records and activity state are excluded. Native resource identities and serialized bytes are copied directly; CRUD and index reconstruction are not used.

Resource enumeration accepts native async iterables, legacy arrays and provider pages shaped as `{ items, nextCursor }`. Built-in filesystem listing can return pages with a numeric offset cursor; local transfers use incremental filesystem iteration directly. Transfer work is bounded to four resources at a time within each resource kind. Empty organizations transfer the organization Sprout; empty databases return a count of zero. Export and import drain accepted persistence work before traversal, and import drains its accepted local writes before returning. The count measures transferred resources or accepted local writes, not crash durability.

Transfers are not atomic snapshots. Active CRUD can change resources while they are enumerated, and independent worker processes can have pending work outside the current persistence instance. Callers must quiesce mutations and drain indexing/persistence on every participating instance when a consistent transfer is required. Imported files do not reconcile already resident Tree state; close or otherwise quiesce target Trees before import and reopen them before relying on imported data. A failed transfer rejects after already-started bounded work completes; earlier writes are not rolled back. The assigned execution function owns any external routing or destination policy. Authorization remains external to this engine.

Terminal oplog failures are reported and disable automatic harvesting through the live harvest.enabled policy. Capacity remains independent. Error archive recovery is not automatic. Fault-injection verification is pending.

### Explicit synchronization

The smallest selectable transfer unit is a named Sprout scope: its configuration, Root directories, branches and leaves. Omitting the selector traverses the organization’s named Seed hierarchy; a named Sprout address or array of addresses selects complete matching Sprouts. The organization Sprouts resource containing the Seed definitions is also transferred. Sync uses the shared physical-resource traversal with the union of local and destination resource identifiers and the existing transfer destination selectors. Resources missing on either side are copied to that side; identical resources require no writes. Differing leaf JSON objects are recursively merged, with newer effective timestamps (valid `updated.on`, otherwise valid `created.on`) taking precedence for conflicting fields and arrays replaced rather than combined. A valid timestamp takes precedence over a missing timestamp; equal or both missing timestamps favor local content. Absence of both valid timestamps on an existing resource is reported with organization ID, UUID, resource kind and affected sides. Only changed sides are written. Native Sprouts, Root and branch resources use the same timestamp precedence but select the complete newer serialized resource rather than merging fields. New structural resources establish created.on and native structural mutations establish updated.on; hydration preserves stored metadata. Organization Seeds are serialized as { created, updated, seeds }, with definitions nested under `seeds`. Sync does not rebuild indexes or guarantee a consistent Seed snapshot when independently modified copies diverge. Validate Root directory integrity before using reconciled data.

Sync does not propagate deletions or run automatically. A previously deleted resource may be recreated if it exists on either side. The returned count measures existing resources visited per destination, not the number of writes or their durability. Local writes use the existing cache-write path. Structural resource consistency, timestamp coverage, resident state visibility and multi-destination reconciliation remain subject to integration verification. Sync is not a transactional snapshot or a replacement for replication. Callers must coordinate quiescence on both sides, drain deferred indexing and persistence before enumeration, await persistence after writes, and ensure resident trees do not retain stale state. Partial Seed selection still transfers the organization-wide Seeds configuration; unrelated definitions and independently modified indexes require validation before use. Multiple destinations are processed sequentially, not as a single convergent transaction.
