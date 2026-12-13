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
    primary,
    uuid,
    path,               // configured storage scope
    data                // serialized contents for write
})
```

The engine also has a `close()` lifecycle boundary. Its log Maps, operation
records, generations and provider clients are private. DB cannot inspect queue
membership, ask for pending resource data, or issue persistence harvesting.

## Operation logs and recovery

Each primary Tree and worker has an incoming log and a processing log. Writes and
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
Startup discovers log directories, rebuilds latest-operation indexes from both
logs, invalidates superseded records and resumes materialization. A successful
`close()` drains local log work and external tasks. A process crash can lose an
operation that had not reached the filesystem; memory acknowledgement is not a
durability guarantee.

## Memory independence

Indexing serializes leaf, branch and root changes into `execute` requests. The
persistence engine snapshots write bytes at handoff, so DB can evict a Tree while
the request is being appended, awaiting processing, materialized or already on
disk. Cold reads use the log before the filesystem and hydrate only the needed
Tree resources. DB eviction does not inspect persistence state or wait for I/O.

The filesystem layout is derived from logical identities and configured scope:

- `<organization>/roots.json` stores organization root definitions.
- `<organization>/<primary>/root.json` stores a primary Tree's root references.
- `<organization>/<primary>/branch/<uuid>.json` stores index branches.
- `<organization>/<primary>/leaf/<hex-uuid>.json` stores leaf documents.
- `<organization>/<primary>/log/<worker>.log` and `<worker>.process.log` hold
  incoming and processing operations.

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

`getTargets(payload)` supplies generic targets; its default result is an empty
array. A target implements `execute(payload)`. External writes are scheduled only
after a local file write or delete has completed. For writes, the engine rereads
the confirmed local bytes before sending the payload. No provider-specific target
or legacy Bucket stage is part of this package.

## CRUD and lifecycle guarantees

In-memory CRUD responses do not wait for filesystem materialization or external
targets. Persistence takes ownership of serialized bytes at handoff. `close()`
drains accepted local and external work; it cannot make previously acknowledged
operations crash-durable before the oplog append completes. Persistence errors are
reported by the persistence engine and do not turn accepted in-memory mutations
into synchronous filesystem transactions.

The browser client uses its IndexedDB implementation and does not import the
Node-only oplog engine. Shared Tree and indexing code have no persistence queue or
filesystem imports.
