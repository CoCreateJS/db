# Architecture

## Composition and ownership

`import DB from '@cocreate/db'` and `await DB.init(server, options)` expose
`config`, `organizations`, organization resolution methods, `execute(payload)`, lifecycle `close()`, and memory diagnostics. Tree is also exported for standalone
composition. There is no separate clustered DB API or compatibility execution path.

Each initialized DB instance owns organization routing and all of its Trees.
The host initializes DB in worker processes; DB does not inspect process roles,
forward requests, assign workers or coordinate other instances. Network affinity
and distributed delivery belong to the host.

`db.organizations.get(id)` returns a fresh merged organization document, resolving tenant records through the platform organization. `db.execute(payload)` uses the payload organization ID to select that context. DB startup Seeds bootstrap the platform organization; tenant Seeds and documents are resolved from the platform and tenant organization records. Memory thresholds and other engine policy remain DB-wide.

Runtime configuration can set `db.storage` and `db.database` for platform organization lookups and for requests that omit their scope. These default to `production` and `app`. An explicit request scope or a resolved tenant host mapping takes precedence for ordinary requests.
The Trees registry keeps one partition per organization UUID. Each partition keeps its resolved Seeds and resident Trees together. The organization document returned by DB keeps its UUID, `seeds` and organization metadata at the top level; it has no nested organization `config` or persistence runtime state. `organization.db`
groups Seed management and organization-scoped payload execution. The physical
persistence resource and resolved path remain DB/Tree dependencies, separate from
organization configuration.
The context resolves a request's primary Tree from the named Seed path and logical scope, then executes against the corresponding local Tree. Sprout addresses include the organization and named storage/database/array scope; logical hierarchy Leaves continue to retain their own UUIDs.
Create/upsert can establish missing named ancestors; concurrent discovery shares
pending creation. Each primary branch has an independent Tree, with its own
leaves, indexes, index queue, execution and its indexing and persistence handoff. Nested
tables remain separate Trees. Primary here identifies a branch, not a process.

The organization-scoped `db.execute(payload)` resolves Seeds locally. Tree
configuration, dispatch, harvesting and closing remain internal DB lifecycle
operations.

## Browser client execution

The browser client exposes `execute(payload)` as its request entrypoint. It
resolves missing organization and user identity from `window.CoCreate.socket`,
executes eligible database operations against its local IndexedDB replica, and
uses that Socket service to send the request and await its correlated response
when available. Successful database responses refresh the replica before the
call returns, including responses to requests that Socket queued.
Without the Socket service, it returns the local result when local storage is
available. DB does not import Socket or establish connections. Node clients can
supply their transport via the `socket` option to `init()`.

Socket may call the DB client for an incoming successful event using
`execute(payload, { send: true })`. This applies the received snapshot locally
and does not send it back. This receive path does not require registered
listeners. The browser client exposes no public `send()` alias.

A standalone engine remains directly composable:

```js
const tree = new Tree()
tree.persistence = persistence
await tree.init({ uuid: primaryUuid, parent: primaryUuid, seeds: { object: {} }, branch: { length: 64, bytes: 0 } })
await tree.execute({ execute: 'object.create', object: { value: 1 } })
```

## Instance-local harvesting

Harvesting removes whole Trees. Pruning is reserved for future branch/leaf removal and is not implemented.

Each Node DB instance captures host available memory once at startup and exposes
that fixed byte count as `db.availableMemory`. Telemetry's host `memory.max` is
converted to pressure relative to this baseline; a 75% threshold means 75% of
the memory available when that DB instance started has since been consumed.
At 75% it starts harvesting its own lowest-weight eligible Trees; at 50% it stops.
There is no collection of weights, placement registry or pressure broadcast
between DB instances. Standalone hosts without telemetry retain explicit control.
On platforms where DB cannot read a startup available-memory baseline, telemetry
thresholds retain the supplied `memory.max` percentage semantics.

Active requests, query iterators and pending indexing protect their engine. Persistence owns handed-off bytes and continues independently of Tree residency. During runtime shutdown, `db.trees.close()` drains indexing handoff and evicts resident Trees. `db.persistence.idle()` observes pending persistence work without disabling subsequent operations.
No secondary leaf cleanup or partial branch eviction is introduced.

LFU selection scans live Tree references for the lowest eligible weight, breaking
ties by UUID. It does not build diagnostic status snapshots or sort the registry.
Limited background cycles select one Tree at a time and yield between removals;
an unlimited explicit harvest removes all eligible Trees in one registry pass.
Harvesting and hydration contain no benchmark payload serialization, per-item
correlation maps or reload timing hooks. Request timings and external resource
measurements belong to the benchmark harness.

The live DB configuration keeps harvesting and admission independent:
`harvest: { enabled, startAt: 75, stopAt: 50 }` and
`capacity: { enabled, rejectAt: 85, resumeAt: 80 }`. Each policy can be disabled
or updated without replacing the configuration object. Harvesting starts and
stops at its own thresholds; capacity rejection starts at `rejectAt` and resumes
at `resumeAt`, preserving state between the thresholds. Both policies require
`0 <= stopAt < startAt <= 100` and `0 <= resumeAt < rejectAt <= 100` respectively.
The central DB API and organization-scoped DB execution apply capacity admission
regardless of persistence configuration. Central DB requests return an unsuccessful
`Memory capacity exceeded` response before routing or mutation. Direct standalone
Tree execution remains outside the DB-composer admission boundary.

Rejection never invokes harvesting or consults its results. No recovery timer or
storage completion subscription is involved. Existing operations,
indexing, persistence and LFU harvesting continue independently. Harvesting uses
only `harvestAt` and `retainAt`, preserving storage eligibility checks and finishing
naturally when no more eligible Trees exist. It does not reserve request capacity
or guarantee immediate RSS reduction by GC.

Removal is one local registry deletion without traversing indexes/leaves or
deleting files. Saved configuration supports selective hydration into a fresh
engine on later requests. Missing adapters add no storage blocker, so harvesting a memory-only Tree is
destructive. Disk-first uses the same eligibility check and can drop an eligible
engine at the next access or indexing/operation boundary. JavaScript GC reclaims graphs once references are no longer retained.

## Storage lifecycle

Successful mutations acknowledge the owning instance's in-memory change without
waiting for filesystem materialization. Indexing reconciles batched changes and
hands serialized Leaf, Branch and Root requests to Persistence through
`execute(payload)`. Persistence snapshots supplied bytes and owns its operation
logs and materialization. DB does not retain storage queues or completion
callbacks. Memory acknowledgement is not a crash-durability guarantee.

Organization `sprouts` and Tree `sprout`, `root`, `branch` and `leaf` writes are owned by the
local DB instance. Disk namespace selection remains the adapter/composer
responsibility; shared-disk coordination is outside this change. Named Tree Sprouts use the encoded organization and named scope:

- `<org>/sprouts.json` (`seeds`): organization Seed definitions, stored directly.
- `<org>/<storage>/<database>/<array>/sprout.json` (`sprout`): Tree metadata and index references; intermediate Trees use the corresponding contiguous named prefix.
- `<org>/<storage>/<database>/<array>/roots/<field>/<integer>.json` (`root`): field index Root directories.
- `<org>/<storage>/<database>/<array>/branches/<field>/<integer>.json` (`branch`): index pages.
- `<org>/<storage>/<database>/<array>/leaves/<hex encoded leaf UUID>.json` (`leaf`): payloads; intermediate hierarchy Trees use their named scope prefix.

Disk constructs this layout from the configured scope, organization, kind and
resource UUID. DB passes no persistence paths or extensions. All built-in providers use the same relative persistence path. Other providers can
choose their own representation while preserving logical reads and queue state.

Closing Trees finishes indexing/handoff and removes the telemetry listener.
`db.persistence.idle()` observes natural completion of queued persistence work
without closing persistence or preventing subsequent operations. Cross-instance
placement, replication, migration and durability coordination remain external work. The configuration layout has no legacy
migration reader.

## Integration boundary

Persistence exposes `execute(request)` and `idle()`; `idle()` observes natural
queue completion without closing the resource. A disabled port completes calls
without storage. Persistence owns log and materialization lifecycles. Shared browser/Node engines do not import
Node cluster; the existing Server capability supplies transport.

CRUD, Socket, IPC and Mesh own authorization, transport, recipient awareness and
replication. DB does not spawn production workers, open connections or promise
transactional snapshots/atomic multi-object batches. Traffic backoff and broader
emergency protection stay outside DB; the composer only supplies the telemetry
admission check described above. See [indexes](indexes.md),
[Seeds](seeds.md), [CRUD](crud.md) and [persistence](persistence.md).

DB initializes its internal persistence subsystem by default. `basePath` maps to its storage directory
setting and file layout. `persistence: false` disables storage; an injected resource is fixed for that DB instance. Reads and handoffs use this single resource. See [persistence](persistence.md) for precedence and provider details.
