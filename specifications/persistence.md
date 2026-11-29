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
entry selects Node filesystem or browser OPFS. Disk itself is unchanged. Node's
default directory remains `~/.cocreate/db`; browser storage defaults to
`CoCreateDB`. `basePath` (also accepted in `config`) maps to Disk's `directory`.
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
    kind: 'leaf',             // leaf, branch, config, roots; directory for clear
    primary: primaryUuid,
    uuid: resourceUuid,
    organization_id,
    path: relativeFilePath,
    data: serializedFile     // writes only
}
```

DB supplies relative paths. The provider chooses its base directory or maps them
to another backing store. Organization roots use `<organization>/config.json`;
Tree catalogs use `<organization>/trees/<primary>/config.json`; branch files use
`<organization>/branches/<uuid>.json`; leaves use
`<organization>/leaves/<hex-encoded-uuid>.json`. UUIDs, encoding and file formats
are unchanged. `primary` groups a Tree's work; organization roots use its ID.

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
    files: { [configUuid]: request }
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

Harvesting checks active operations, pending indexing and
`tree.persistence.queue[tree.uuid]`. A queued primary is protected. Missing
persistence adds no storage blocker; harvesting memory-only Trees discards data.
Subsequent telemetry samples or explicit harvesting cycles recheck this map.
DB retains no completion/error ledger. Deleted leaf objects release individually
after their index removal and handoff, independently of persistence backlog.
Diagnostics use `pendingPersistenceCount`; there is no `pendingDiskCount` alias.

`tree.close()` finishes indexing and request handoff without waiting for storage.
The host owns provider shutdown; default Disk exposes optional `idle()` for host
coordination/tests. DB never calls it. `tree.persist()` delegates to a provider's
optional `persist()` method; it does not impose a storage policy.

Replication, writer election, multi-provider coordination, Workflow integration
and provider-specific recovery remain outside the engine. An adapter may compose
multiple stores behind this one boundary.
