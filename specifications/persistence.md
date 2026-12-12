# Persistence

DB exposes one replaceable `persistence` resource and owns its default
persistence lifecycle in `src/server/persistence/`. The subsystem owns local storage
reads, writes, deletes, queue state, leaf-log consolidation, retries, optional
Bucket staging and errors. There is no separate Tree `disk` property or
provider-specific read fallback. Custom resources can still replace the default.

## Initialization and replacement

```js
import DB from '@cocreate/db'

const db = await DB.init(server, { prompt: false, basePath: '/var/lib/cocreate/db' })
const original = db.persistence
// Retain the original implementation and add behavior at its boundary.
db.persistence = {
    ...original,
    execute(request) { return original.execute(request) }
}

const memory = await DB.init({}, { prompt: false, persistence: false })
```

With no supplied resource, DB initializes its internal persistence subsystem.
Its conditional entry selects the Node filesystem or browser OPFS backend. Node's
default directory remains `~/.cocreate/db`; browser storage defaults to
`CoCreateDB`. The configured `path` (or `basePath`/`directory`) supplies the storage
scope; explicit options take precedence. The built-in backend also receives this
scope as its initialization directory.
The existing `directory` setting remains supported. Explicit option values take
precedence over configuration. `concurrency` and `onError` are passed to the
built-in backend. An injected adapter already owns its directory/configuration.

`options.persistence` supplies a replacement; otherwise DB uses
`server.persistence`, then the built-in subsystem. `persistence: false`, either in options
or configuration, disables initialization and storage. Explicit options take
precedence; configuration disabling overrides host defaults. Disabled ports
expose a no-op implementation with an empty queue and normal read/has responses.

Assigning `db.persistence` changes the resource used for organization roots and updates resident Trees
and future Trees. Setting it to `false` disables storage. Replacing a resource
does not migrate existing files, cancel the old resource's queue, or drain it.
Developers can wrap/retain the previous implementation to compose those policies.
Invalid adapters are rejected before replacement. A compatible adapter exposes
`execute(request)` and `queue`.

Standalone `new Tree()` remains platform-independent and memory-only until its
composer assigns `tree.persistence`. It does not initialize a backend itself.

Existing retention settings (`diskFirst`, `setDiskFirst`, `disk-first`,
`disk-cache`) retain their names and behavior; they operate on this one resource.
`disk-cache` clears its configured contents at startup. Disk-first requires an
attached resource. Node defaults to adaptive mode; browser DB defaults to
disk-first when persistence is enabled, and adaptive when disabled.

## Request and read contract

```js
{
    operation: 'write',       // write, delete, read, has, cancel; clear for startup
    kind: 'leaf',             // roots, root, branch, leaf; directory for clear
    primary: primaryUuid,
    uuid: resourceUuid,
    organizationId,
    path: configuredPath,     // optional storage scope, never an resource filename
    data: serializedFile     // writes only
}
```

DB supplies logical identities and the configured storage scope. It does not
build directories, filenames, UUID encodings or extensions. Built-in providers share one canonical relative persistence path, resolved by `persistencePath()`. Provider-specific base directories and bucket prefixes are applied separately. Native resource kinds and awareness arrays share the names `roots`, `root`, `branch` and `leaf`. `roots.json` stores the definitions directly, without a wrapper. The built-in filesystem backend stores one `<organization>/roots.json`,
`<organization>/<primary>/root.json`,
`<organization>/<primary>/branch/<uuid>.json` and
`<organization>/<primary>/leaf/<hex-encoded-uuid>.json` under that scope. Organization IDs
are encoded by the filesystem backend. Each primary branch record is addressed by its primary UUID and stores root
branch references. Index branches use their own UUIDs. There is no
`trees/` directory. These distinct payloads are preserved rather than merged
into the organization root map or provider API records. `primary` groups a
Tree's work; organization persistence uses the organization ID. This layout change does not migrate
existing files from the previous layout.

All file reads use the same representation as the built-in backend: serialized contents or
`undefined` for a miss. Leaf files encode `{ object: leaf }`; branches and
configurations encode their stored structures. No plain-document secondary read
contract exists. Memory hits avoid persistence. Cold reads hydrate only the
selected files; hydration does not echo writes to the same provider or reindex.
An explicit not-found result is a miss. Other read failures surface to the caller.
Returned document identity and scope are validated.

## Handoff and queue

After an in-memory mutation is accepted, DB returns its response without waiting
for indexing, Disk I/O, or remote persistence. Index reconciliation runs next;
only after it has made the derived index state current does DB hand off the
corresponding leaf and branch changes. DB does not wait for storage, retain
completion promises, or subscribe to completion callbacks. Memory acknowledgement
is not durability. Adapters must not mutate requests or their serialized data.

```js
persistence.queue[primaryUuid] = {
    leaf: { [leafUuid]: request },
    branch: { [branchUuid]: request },
    root: { [primaryUuid]: request },
    roots: { [organizationUuid]: request }
}
```

Queue state is read-only to DB and covers pending, in-flight and failed work,
with the latest accepted request per resource. Each group has a non-enumerable
`size`. A group disappears after completion or cancellation. Failed work remains
visible until the adapter resolves, replaces or cancels it. A replacement must
preserve this contract. The provider also protects reads from queued deletes,
older stored versions and mutations accepted during an in-flight read.

`cancel` removes pending work without deleting a stored file or aborting an active
writer. `delete` removes a file. Same-path mutations stay ordered; other files can
execute concurrently. Error reporting and retries remain adapter-owned.

## Staged durability and ownership

The built-in local adapter has two write queues. `roots`, `root`, and `branch`
writes use the priority queue. `leaf` writes use the lower-priority
queue and start only when no priority write is waiting or active. Harvest may
snapshot a primary's queued leaves into its length-indexed `leaves.log`; reads
can resolve those entries by byte offset while the adapter later materializes them as
individual leaf files. Log materialization and ordinary leaf-file writes share
the lower-priority stage. The log is removed after its entries are materialized.

Remote persistence is downstream of local write completion. The Bucket stage
observes successful local writes/deletes, coalesces them in its own
queue, and attempts remote work after its debounce. When an incoming item's
server or worker owner differs from the current owner, DB's ownership/election
path must issue `cancel` for that organization's primary, kind, and UUID before
the new owner submits its write. This lets queued local and remote work be removed
before either stage starts. Cancellation does not roll back a completed local
write or abort an operation already in flight. Persistence remains last and must
not delay the memory response or index reconciliation.

## Harvesting and shutdown

Harvest selection checks active operations and pending indexing, choosing the
lowest-weight candidate for pressure-driven cleanup. If storage is pending, DB
sends `operation: 'harvest', kind: 'root', uuid: primary` through persistence
and awaits that maintenance request. The built-in adapter waits for relevant root/branch
writes and saves pending leaves together in a primary-local `leaves.log` before
clearing their queue entries. Other adapters may leave this request as a no-op;
their existing queue state still protects the Tree.

Before dropping the Tree, DB rechecks active operations, indexing and
`tree.persistence.queue[tree.uuid]`. Pressure-driven cleanup also rechecks that
harvesting is still active. Concurrent mutations retain queue protection.
Missing persistence adds no storage blocker; memory-only harvesting discards data.
DB retains no storage completion/error ledger. Ordinary CRUD remains
fire-and-forget; only harvest maintenance awaits storage. Deleted leaf objects release individually
after their index removal and handoff, independently of persistence backlog.
Diagnostics use `pendingPersistenceCount`; there is no `pendingDiskCount` alias.

`tree.close()` finishes indexing and request handoff without waiting for storage.
`db.close()` finishes active requests and Tree indexing, then waits for the adapter's
`idle()` when available. With the built-in adapter this includes pending local and
Bucket work. `tree.persist()` delegates to a provider's optional `persist()` method.

DB's ownership/election path chooses the writer from the incoming server/worker
identity and issues the scoped `cancel` request when that ownership changes. An
adapter may compose Disk and remote stores behind this one boundary while
preserving the queue ordering, coalescing, and cancellation contract.

Implementation status: the internal local adapter and Bucket stage expose the
required queue cancellation behavior, but the current DB send path does not issue
cancellation from server/worker ownership changes. That wiring is required before
the election portion of this contract is complete.

Cold leaf reads resolve their primary from organization roots before calling the
adapter. UUID-only requests without a complete root path may probe multiple candidate
primaries; each request includes an actual primary UUID. Creation checks supplied
UUIDs against identities already known in the current worker without reading
persistence. The adapter maintains no separate ownership locator. UUID strings are unchanged.

The built-in adapter prioritizes roots/root/branch files over individual leaf
files. Reads use queued state, then the primary's length-indexed leaf log, then
leaf files. Harvest writes the log before DB drops the Tree; later materialization
can continue independently of the Tree, and `idle()` includes this work. Deleted
log entries mask older files. Restart lookup and materialization are lazy per
primary. No log layout or materialization scheduling is owned by DB.

## Missing field index roots

When a saved field index root is missing or empty, DB can rebuild it from the
primary Tree's root catalog. Recovery requires a readable catalog, all listed
objects, and matching catalog and field entry counts. DB writes the rebuilt
branches before publishing the replacement root reference. The adapter must
support `idle()` for that ordering. A missing catalog, missing child branch, or
invalid nonempty JSON still surfaces a read error.
