# Persistence

DB exposes one `persistence` resource. It owns storage reads, writes, deletes,
queue state, execution, consolidation, retries and errors. There is no separate
DB or Tree `disk` property, secondary source, provider-specific read fallback,
or DB-owned storage queue.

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

With no supplied resource, DB initializes `@cocreate/disk`. Its conditional package
entry selects Node filesystem or browser OPFS. Node's
default directory remains `~/.cocreate/db`; browser storage defaults to
`CoCreateDB`. The configured `path` (or `basePath`/`directory`) supplies the storage
scope; explicit options take precedence. Default Disk also receives this scope as
its initialization directory.
The existing `directory` setting remains supported. Explicit option values take
precedence over configuration. `concurrency` and `onError` are passed to default
Disk initialization. An injected adapter already owns its directory/configuration.

`options.persistence` supplies a replacement; otherwise DB uses
`server.persistence`, then default Disk. `persistence: false`, either in options
or configuration, disables initialization and storage. Explicit options take
precedence; configuration disabling overrides host defaults. Disabled ports
expose a no-op implementation with an empty queue and normal read/has responses.

Assigning `db.persistence` updates current organization contexts, resident Trees
and future Trees. Setting it to `false` disables storage. Replacing a resource
does not migrate existing files, cancel the old resource's queue, or drain it.
Developers can wrap/retain the previous implementation to compose those policies.
Invalid adapters are rejected before replacement. A compatible adapter exposes
`execute(request)` and `queue`.

Standalone `new Tree()` remains platform-independent and memory-only until its
composer assigns `tree.persistence`. It does not initialize Disk itself.

Existing retention settings (`diskFirst`, `setDiskFirst`, `disk-first`,
`disk-cache`) retain their names and behavior; they operate on this one resource.
`disk-cache` clears its configured contents at startup. Disk-first requires an
attached resource. Node defaults to adaptive mode; browser DB defaults to
disk-first when persistence is enabled, and adaptive when disabled.

## Request and read contract

```js
{
    operation: 'write',       // write, delete, read, has, cancel; clear for startup
    kind: 'leaf',             // leaf, branch, config; directory for clear
    primary: primaryUuid,
    uuid: resourceUuid,
    organization_id,
    path: configuredPath,     // optional storage scope, never an artifact filename
    data: serializedFile     // writes only
}
```

DB supplies logical identities and the configured storage scope. It does not
build directories, filenames, UUID encodings or extensions. Providers choose
their physical layout. Default Disk stores one `<organization>/config.json`,
`<organization>/<primary>/root.json`,
`<organization>/<primary>/branch/<uuid>.json` and
`<organization>/<primary>/leaf/<hex-encoded-uuid>.json` under that scope. Organization IDs
are encoded by Disk. Primary index catalogs are branch records addressed by
their existing primary UUID; index pages use their own branch UUIDs. There is no
`trees/` directory. These distinct payloads are preserved rather than merged
into organization configuration. `primary` groups a Tree's work; organization
configuration uses the organization ID. This layout change does not migrate
existing files from the previous layout.

All file reads use the same representation as Disk: serialized contents or
`undefined` for a miss. Leaf files encode `{ object: leaf }`; branches and
configurations encode their stored structures. No plain-document secondary read
contract exists. Memory hits avoid persistence. Cold reads hydrate only the
selected files; hydration does not echo writes to the same provider or reindex.
Unavailable reads are misses; returned document identity and scope are validated.

## Handoff and queue

After indexing, DB submits changed leaves, branches and configurations once to
`persistence.execute(request)`. Write/delete calls insert or replace adapter-owned
work immediately. DB does not wait for storage, retain completion promises or
subscribe to completion callbacks. Memory acknowledgement is not durability.
Adapters must not mutate requests or their serialized data.

```js
persistence.queue[primaryUuid] = {
    leaves: { [leafUuid]: request },
    branches: { [branchUuid]: request },
    roots: { [configUuid]: request }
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

## Harvesting and shutdown

Harvest selection checks active operations and pending indexing, choosing the
lowest-weight candidate for pressure-driven cleanup. If storage is pending, DB
sends `operation: 'harvest', kind: 'branch', uuid: primary` through persistence
and awaits that maintenance request. Default Disk waits for relevant root/branch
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
The host owns provider shutdown; default Disk exposes optional `idle()` for host
coordination/tests. DB never calls it. `tree.persist()` delegates to a provider's
optional `persist()` method; it does not impose a storage policy.

Replication, writer election, multi-provider coordination, Workflow integration
and provider-specific recovery remain outside the engine. An adapter may compose
multiple stores behind this one boundary.

Cold leaf reads resolve their primary from organization roots before calling the
adapter. UUID-only requests without a complete route may probe multiple candidate
primaries; each request includes an actual primary UUID. Supplied UUID creation
checks other configured primaries for duplicates; generated UUIDs skip those
checks. Disk maintains no separate ownership locator. UUID strings are unchanged.

Default Disk prioritizes configuration/root/branch files over individual leaf
files. Reads use queued state, then the primary's length-indexed leaf log, then
leaf files. The adapter materializes logged leaves independently after the Tree
can be dropped; its `idle()` includes this work. Deleted log entries mask older
files. Restart lookup and materialization are lazy per primary. No log layout or
materialization scheduling is owned by DB.
