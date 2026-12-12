# Architecture

## Composition and ownership

`import DB from '@cocreate/db'` and `await DB.init(server, options)` expose
`config`, `organizations`, `persistence`, `execute(payload)`, lifecycle `close()`, and
memory diagnostics. Tree is also exported for standalone
composition. There is no separate clustered DB API or compatibility execution path.

Each initialized DB instance owns organization routing and all of its Trees.
The host initializes DB in worker processes; DB does not inspect process roles,
forward requests, assign workers or coordinate other instances. Network affinity
and distributed delivery belong to the host.

`db.organizations.get(id)` returns the internal organization context, resolving tenant records through the platform organization. `db.execute(payload)` uses the payload organization ID to select that context. DB startup roots bootstrap the platform organization; tenant roots and persistence API records are resolved inside DB. Memory thresholds and other engine policy remain DB-wide.

Runtime configuration can set `db.storage` and `db.database` for platform organization lookups and for requests that omit their scope. These default to `production` and `app`. An explicit request scope or a resolved tenant host mapping takes precedence for ordinary requests.
The Trees registry keeps one partition per organization UUID. Each partition keeps its resolved roots and resident Trees together. The organization record returned by DB keeps `_id`, `roots`, resolved `persistence`, and
organization metadata at the top level; it has no nested organization `config` or
path. Its persistence entries are provider/API configuration. `organization.db`
groups root management and organization-scoped payload execution. The physical
persistence resource and resolved path remain DB/Tree dependencies, separate from
organization configuration.
The context resolves a request's primary branch UUID from config.roots and executes against the corresponding local Tree.
Create/upsert can establish missing named ancestors; concurrent discovery shares
pending creation. Each primary branch has an independent Tree, with its own
leaves, indexes, index queue, execution and its persistence resource. Nested
tables remain separate Trees. Primary here identifies a branch, not a process.

The organization-scoped `db.execute(payload)` resolves roots locally. Tree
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
await tree.init({ uuid: primaryUuid, parent: primaryUuid, roots: { object: {} }, size: 64 })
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

Active requests and query iterators protect their engine. Pending indexing and adapter-owned storage queue entries protect unfinished work. `db.close()` is a lifecycle boundary: it blocks new requests, waits for active requests, drains Tree indexing, then awaits `persistence.idle()` when the adapter provides it.
Subsequent telemetry samples and explicit harvesting cycles recheck those maps;
DB does not subscribe to storage completion.
No secondary leaf cleanup or partial branch eviction is introduced.

LFU selection scans live Tree references for the lowest eligible weight, breaking
ties by UUID. It does not build diagnostic status snapshots or sort the registry.
Limited background cycles select one Tree at a time and yield between removals;
an unlimited explicit harvest removes all eligible Trees in one registry pass.
Harvesting and hydration contain no benchmark payload serialization, per-item
correlation maps or reload timing hooks. Request timings and external resource
measurements belong to the benchmark harness.

Memory configuration defaults to `{ harvestAt: 75, retainAt: 50, rejectAt: 85, resumeAt: 80 }`.
Telemetry activates rejection at or above `memory.rejectAt` and deactivates it at
or below `memory.resumeAt`, preserving the previous state between the thresholds.
Configuration requires `0 <= resumeAt < rejectAt <= 100`, independently of the
harvesting thresholds. With persistence attached, the centralized `db.execute` entry
rejects all incoming CRUD while this state is active. It returns an unsuccessful
response with `Memory capacity exceeded` before routing or mutating the request.
Memory-only admission is unchanged. Direct organization/standalone Tree execution
remains outside this DB-composer admission boundary.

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
awaiting indexing or storage. Indexing reconciles batched changes, then submits
serialized leaf, branch and configuration requests once to Persistence. It exposes `execute` and its `queue`, grouped by
primary UUID into leaves, branches and roots. Queue membership covers pending,
in-flight and failed work and determines harvesting eligibility along with active
operations and indexing. DB keeps no storage promises, completion callbacks or
duplicate storage queue.

Adapters own coalescing and write concurrency. Disk serializes writes/deletes to
the same path and bounds concurrent I/O across groups. A pending request can be
cancelled; a request already taken by the writer finishes normally. Other stores can be composed behind this one resource. Memory acknowledgement
does not certify durability; no public flush endpoints exist.

Organization `roots` and engine `root`/`branch`/`leaf` writes are owned by the
local DB instance. Disk namespace selection remains the adapter/composer
responsibility; shared-disk coordination is outside this change. The UUID layout under an encoded organization is:

- `roots.json` (`roots`): organization root definitions, stored directly.
- `<primary UUID>/root.json` (`root`): the primary Tree definitions and index branch references.
- `<primary UUID>/branch/<index UUID>.json` (`branch`): index pages.
- `leaf/<hex encoded leaf UUID>.json`: payloads.

Disk constructs this layout from the configured scope, organization, kind and
resource UUID. DB passes no persistence paths or extensions. All built-in providers use the same relative persistence path. Other providers can
choose their own representation while preserving logical reads and queue state.

Closing finishes indexing/handoff and removes the telemetry listener; adapter
shutdown and storage draining belong to the host. Cross-instance
placement, replication, migration and durability coordination remain external work. The configuration layout has no legacy
migration reader.

## Integration boundary

Persistence exposes `execute(request)` and `queue`; a disabled port exposes an empty map and
completes calls without storage. Persistence owns grouping/timing/provider selection. `tree.persist()`
delegates to its optional `persist()`. Shared browser/Node engines do not import
Node cluster; the existing Server capability supplies transport.

CRUD, Socket, IPC and Mesh own authorization, transport, recipient awareness and
replication. DB does not spawn production workers, open connections or promise
transactional snapshots/atomic multi-object batches. Traffic backoff and broader
emergency protection stay outside DB; the composer only supplies the telemetry
admission check described above. See [indexes](indexes.md),
[roots](roots.md), [CRUD](crud.md) and [persistence](persistence.md).

DB initializes its internal persistence subsystem by default. `basePath` maps to its storage directory
setting and file layout. `persistence: false` disables storage; an injected
resource or public `db.persistence` assignment replaces it across existing and
future Trees. Reads, handoffs, diagnostics and harvesting use this single
resource. See [persistence](persistence.md) for precedence and provider details.
