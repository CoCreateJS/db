# CoCreateDB

**A client-server database engine for building distributed databases, built around living leaves, automatic indexing and configurable Seeds.**

The Node.js engine keeps its working set in memory and uses a replaceable filesystem persistence resource for storage, recovery and pressure relief. The browser client stores documents and indexes directly in IndexedDB. Objects retain their identity as they are queried and updated, while index entries reference the objects directly. The engine provides a common CRUD interface for data and structural leaves without requiring an external database provider or network connection.

The tree selector is stored as `_tree`; application documents may use `root` as ordinary data. Persisted leaves from older versions that used `root` for the tree selector are migrated when loaded.

CoCreateDB runs as a local database in both browser clients and Node.js servers. CoCreate CRUD and communication layers can connect those database instances into a distributed application. Each instance owns its local state; the client and server can therefore perform local database work without treating the browser as only a remote UI or cache.

> Development status: Node persistence materializes named Sprouts, Roots, Branches and Leaves. Eligible Sprout and Leaf materialization participates in the canonical Awareness lifecycle described in [the Awareness specification](specifications/awareness.md). Native distributed convergence remains subject to integration validation; this is not yet a production release.

## Features

- Adaptive Hot-memory and Warm-local-disk residency with direct UUID lookup.
- Automatic indexing of scalar values, including nested keys using dot notation.
- Living leaves and index entries that reference the original object.
- Configurable Seed hierarchies with dynamic request-driven Seed names.
- Shared create, read, update and delete operations across configured Seeds.
- Indexed equality/range queries, AND/OR/NOR selection, multi-field sorting and pagination.
- Update operators through `@cocreate/utils`.
- Transferable Seed configuration that preserves identities.
- Independent local DB instances in standalone applications and worker processes.
- Replaceable persistence and distributed communication through external capabilities.

## Client-server database model

Application code imports the same `@cocreate/db` entry in both environments. The entry composes Tree, CRUD, query planning and one `persistence` resource. By default DB initializes its internal persistence subsystem; host supplied persistence resources use the `execute(request)` contract and an optional `idle()` observation method. Set `persistence: false` for memory-only operation.

| Runtime | Storage and default | Processing model |
| --- | --- | --- |
| Browser client | Native IndexedDB | Transactional local CRUD and indexed retrieval |
| Node server | Built-in persistence using the filesystem by default | Adaptive by default; existing disk-first and disk-cache settings use persistence |
| Node worker | Owns its DB instance and local Trees | Executes CRUD, planning, indexing, writes and harvesting directly |

The DB engine supplies local CRUD, UUID identity, Seed configuration, indexes and residency. Persistence maintains canonical native resource registrations and uses Send's indexed discovery during peer acquisition. Send resolves native holders and logical client subscriptions; Socket owns live connections and transport. Importing DB alone does not establish network connections or guarantee distributed convergence. See [runtime integration](#runtime-integration), [canonical Awareness](specifications/awareness.md) and [the architecture specification](specifications/architecture.md).

## Getting started

Package: [`@cocreate/db`](https://www.npmjs.com/package/@cocreate/db) · Repository: [CoCreateJS/db](https://github.com/CoCreateJS/db)

For the current development implementation, install dependencies from the checked-out Next branch:

```sh
npm install
npm test
```

The examples below use the development source. Once this implementation is published, use the package import `@cocreate/db` instead.

```js
import DB from '@cocreate/db'

const database = await DB.init({ organizationId: 'example' }, {
    prompt: false,
    config: { seeds: {
        storage: {},
        database: { parent: 'storage' },
        array: { parent: 'database' },
        object: { parent: 'array' },
        index: { parent: 'array' }
    } }
})
const context = {
    organizationId: 'example',
    storage: 'production',
    database: 'application',
    array: 'products'
}
const created = await database.send({
    ...context,
    execute: 'object.create',
    object: { name: 'Keyboard', price: 80, quantity: 10 }
})

const uuid = created.object[0].uuid

const result = await database.send({
    ...context,
    execute: 'object.read',
    object: { uuid }
})
```

`send()` returns the CRUD envelope with a `success` flag and an array under the requested Seed name. The input may be a single object or an array of objects. Check `success` before using the result; failures include an `error` array.

## CRUD operations

Native leaf creation initializes missing `created.on` (Unix milliseconds) and `created.by`; updates that change a leaf set `updated.on` and `updated.by`. Actor precedence is `by`, `userId`, `clientId`, then `serverId`; absent identity is omitted. Creation preserves supplied metadata and does not initialize `updated`. Reads, hydration and persistence transfers preserve metadata.

### Read

Read by UUID directly, by a named identity, or by a filter:

```js
const result = await database.send({
    ...context,
    execute: 'object.read',
    filter: {
        query: { price: { $gte: 50, $lte: 100 } },
        startingIndex: 0,
        limit: 20
    }
})
```

A UUID identifies a leaf directly. Supplied Seed constraints are still checked. Filters support dot-notation keys such as `profile.name`. A filter limit of `0` requests all local matches. Results describe the local database, not necessarily the complete contents of an external storage provider or cluster.

### Update

```js
const result = await database.send({
    ...context,
    execute: 'object.update',
    object: { uuid, '$inc.quantity': 5, price: 90 }
})
```

The update response contains resulting live leaves under `object` and accepted mutations under `$update`. Utils owns the shared operator and timestamp reconciliation semantics.

### Delete

```js
const result = await database.send({
    ...context,
    execute: 'object.delete',
    object: { uuid }
})
```

The response contains the leaves actually deleted. Structural leaves with children cannot be deleted until those children are removed.

## Leaves and Seeds

A **leaf** is a data or structural object with a UUID. A **Seed** defines a logical hierarchy entry in the organization’s flat Seed map. `parent` identifies its parent Seed by UUID after resolution. Seeds are definitions, not separate storage engines.

An unresolved organization Seed definition can omit UUIDs and name parents directly:

```js
const organizationConfig = {
    seeds: {
        storage: {},
        database: { parent: 'storage' },
        array: { parent: 'database' },
        object: { parent: 'array' },
        index: { parent: 'array' }
    }
}
```

Before executing CRUD, DB assigns UUIDs to Seeds, resolves parent names to parent UUIDs, and writes the resolved Seed map back to the caller’s organization config. A Seed without a parent is an independent entry point. The DB composer uses each request's `organizationId` to select or create an organization context. Organization is not a configured Seed; the Tree carries `tree.organizationId`, and its Disk paths are rooted under that ID.

```js
const database = await DB.init({}, {
    config: {
        seeds: {
            $tenant_id: {},
            $project_id: { parent: '$tenant_id' },
            object: { parent: '$project_id' }
        }
    }
})
```

Create and upsert can establish missing structural ancestors; reads do not create them. Seed names in the payload resolve directly through the flat Seed map, and DB follows parent references through the Trees to reach the requested data. The resolved Seed map is a top-level property of the internal organization context:

```js
const organization = await database.organizations.get(context.organizationId)
const seeds = organization.seeds
```

Each organization owns its Seed definitions. DB resolves missing UUIDs and stores the resolved definitions with the organization record. Ordinary objects remain in their Trees and persistence resource.

## Living leaves and automatic indexing

Each primary Tree maintains its own UUID-keyed leaf Map, field/type indexes, queue and weight. Trees do not share leaves or reference other Trees. Index entries reference their original object rather than storing a second complete copy. Each tree has a top Branch and index branches that organize scalar values and support ordered range traversal. Query planning selects an available candidate index and verifies matching objects against the query.

A live leaf internally exposes `getValue`, `setValue`, `getIndex` and `delete` methods through its prototype. Use `tree.execute(payload)` or `db.execute(payload)` for supported mutations; direct property assignment bypasses index maintenance. UUID, Seed ownership and parent are immutable through updates; structural names are also protected.

The index primitives are independently usable from the source modules. Their low-level interfaces are not yet a stable package-level contract. The stateless Tree execution function applies updates through Utils. Ordinary updates mutate live leaves directly; timestamp reconciliation uses cloning only when required by its merge semantics.

## Runtime integration

Harvesting removes an entire resident Tree, including its branches and leaves.
Pruning is reserved for possible future removal of individual branches or leaves; no pruning API is implemented.

The public entry is `import DB from '@cocreate/db'` and `await DB.init(server, options)`.
The result exposes `config`, `organizations`, `getOrganizationId`,
`getOrganization`, `execute`, `trees.close()` and the `persistence` resource. In Node,
`availableMemory` is the fixed number of host available-memory bytes captured
when that DB instance starts. `getOrganization()` returns a fresh merged
organization document; it does not discover persistence API records. DB startup
Seeds initialize the platform context and tenant records are resolved through
that context. Each primary Tree owns execution and planning; Persistence owns
its independent operation logs and filesystem lifecycle.

Tree eviction and persistence completion are independent operations. For runtime
shutdown, close Trees to drain indexing handoff and evict resident Trees, then
await `db.persistence.idle()` to observe natural completion of queued persistence
and Awareness work. `idle()` does not close persistence or prevent subsequent
operations.

```js
const organization = await db.organizations.get(context.organizationId)
organization.uuid                // tenant identity
organization.seeds               // resolved Seed entry map
organization.storage             // optional storage workflow name retained by DB
organization.db.seeds.get()       // Seed configuration API
await organization.db.execute(payload) // organization-scoped payload dispatch
```

DB retains an organization record's string `storage` value but does not interpret
or execute it. Existing organization records that use the former `persistence`
field are not rewritten automatically; migrate those records to `storage`
before relying on the new property.

```js
import DB from '@cocreate/db'

// Default local persistence is initialized internally; observe completion when needed.
const db = await DB.init(server, { config: { persistence: { path: '/var/lib/cocreate/db' } } })
await db.trees.close()
await db.persistence?.idle()
// An independent DB with persistence explicitly disabled.
const memory = await DB.init({}, { config: { persistence: { enabled: false }, harvest: { enabled: false } } })
```

The persistence resource is configured during initialization. Public persistence operations use `db.execute()` with the `db.persistence.*` namespace. A host supplied persistence resource implements `execute(request)` and may implement `idle()` to await pending work. With DB-managed filesystem persistence, a developer can assign one external execution function:

```js
db.persistence.storage.execute = async request => {
    // Handle the native persistence request and return its native result.
}
```

DB invokes the currently assigned function for external cold reads and accepted resource handoffs. Without an assigned function, ordinary reads, writes and deletes use local persistence only. The function receives the native request, including organization and resource identity, operation, path, byte payload or range fields as applicable. DB does not select or iterate external destinations.

In standalone usage no server is required. The host initializes a complete DB in each worker. Every request executes locally; DB does not inspect process roles or forward requests. Network affinity and distributed delivery belong to the host. The `size` option controls index branch sizing.

Local state defaults to `mode: 'adaptive'` with memory acknowledgement. Built-in persistence initialization uses `config.persistence.path`; Tree adds each organization's directory. `mode: 'disk-cache'` clears the DB-managed base on startup.

In Node, each DB instance captures host `MemAvailable` once at startup as its
fixed `availableMemory` baseline. Telemetry's node-wide `memory.max` is converted
to memory pressure relative to that baseline; thresholds therefore refer to the
same startup capacity throughout the DB lifetime.

DB merges defaults, server configuration, initialization options and database
configuration into one live `db.config` object. Operational policies are read
when needed; merging configuration does not recreate initialized resources.

```js
{
    harvest: { enabled: true, startAt: 75, stopAt: 50 },
    capacity: { enabled: true, rejectAt: 85, resumeAt: 80 }
}
```

Harvesting removes the lowest-weight eligible Trees when pressure reaches
`harvest.startAt` and stops at `harvest.stopAt`. Setting
`db.config.harvest.enabled = false` disables automatic eviction, including
disk-first eviction. Active operations and indexing protect active work.

Capacity independently rejects new DB execution at `capacity.rejectAt` and
resumes at `capacity.resumeAt`. Between thresholds the previous admission
state is preserved. Set `db.config.capacity.enabled = false` to disable this
policy. The main DB execution API returns a structured capacity error; direct
organization execution uses its existing exception-based guard. Standalone
Trees remain independent.

Harvesting and capacity do not depend on persistence. Memory-only databases
may enable eviction or disable it to retain resident data. With persistence,
evicted resources can be recovered from storage. Persistence owns handed-off
bytes independently; eviction does not wait for disk materialization.

Import the standalone constructor with `import { Tree } from '@cocreate/db'`; configure
standalone Trees directly with `Tree.init()` options. Organization Tree configuration
is an internal routing detail.
DB sends logical resource identities and the configured storage scope; the
adapter owns physical paths. The built-in filesystem backend stores the organization Sprout in
`<organization>/sprouts.json`, each Tree Sprout in
`<organization>/<seed>/sprout.json`, index Root directories in
`<organization>/<seed>/root/<uuid>.json`, Branches in
`<organization>/<seed>/branch/<uuid>.json`, and Leaves in
`<organization>/<seed>/leaf/<hex-encoded-uuid>.json`. Cold leaf reads resolve
the primary before accessing storage; UUID-only requests without the owning Seed
may check multiple candidate primaries. There is no separate `trees/`
directory. Existing Seed-named files are not automatically migrated. See [the one-time Seed-to-Sprout migration procedure](specifications/seed-to-sprout-migration.md) for local, external, Awareness and pending-oplog requirements.

Each DB instance manages its own Trees and queues on its process's JavaScript thread. Separate worker processes provide parallelism across instances; DB adds no IPC execution layer. The host controls worker initialization and organization affinity. Physical filesystem layout and shared-disk strategies are handled by the persistence backend.

### Browser storage

The browser package entry selects the native IndexedDB client. Organization configuration, documents and indexes are stored in IndexedDB; no filesystem adapter is required. If IndexedDB is unavailable, the client can use the configured Socket transport, but local-only requests require IndexedDB.

The browser DB client uses the existing `window.CoCreate.socket` service when available to send requests and await their responses. It applies incoming successful database events locally without registering Socket listeners. Socket owns the connection; DB does not import Socket or establish one.

### Persistence and awareness

Public resource operations use `db.execute({ execute: 'db.persistence.read', organizationId, seed, kind, uuid })`. The same namespace supports `write`, `delete`, `has`, `list`, `import`, `export` and `sync`. Import and export select either the entire DB by omitting `organizationId` or one organization by providing it; they preserve native resource files and do not reconstruct documents or indexes. Explicit sync reconciles the union of local and destination resources within selected named Sprout scopes using `updated.on` or falling back to `created.on`. Leaves merge fields; structural resources retain the complete newer representation. Transfers are bounded and paginated but are not atomic snapshots; quiesce and drain participating instances when consistent transfer is required. Sync does not replicate automatically, propagate deletions or rebuild indexes. See the persistence specification for transfer limitations and recovery behavior.

The persistence resource descriptor and the Awareness address are separate contracts. Persistence uses resource kinds and named Sprout scope; Awareness records use the applicable logical `storage`, `database`, and `array` names, plus `object` for an individual Leaf UUID. Root and Branch are internal structural resources and are not separately registered. The Awareness collections are `system / awareness / objects` for native resource holders and `system / awareness / clients` for logical client access.

Tree hands serialized resource operations to `persistence.execute(request)`. The
persistence engine snapshots write data, owns operation logs and filesystem
materialization, and checks its logs before disk on reads. It exposes only
`execute()` and `idle()`; DB does not inspect persistence state or wait for
materialization before evicting a Tree. CRUD responses acknowledge in-memory
changes, not crash durability. `db.trees.close()` waits for indexing handoff; persistence independently processes accepted work. External storage is opt-in through generic targets and runs
after local materialization confirms the resource bytes.

See [persistence](specifications/persistence.md) and [canonical Awareness](specifications/awareness.md) for registration, acquisition and routing boundaries. Persistence descriptors are not Send discovery metadata. Send deduplicates equivalent holder destinations; it does not make the underlying upserts unique.

## Tests and benchmarks

```sh
npm test
npm run benchmark -- 1000
BENCH_MODE=restored npm run benchmark -- 1000
npm run benchmark:ranges
```

Correctness tests and Node.js benchmarks live under `test/`. See [benchmark instructions](test/benchmarks/README.md), [baseline reports](test/benchmarks/providers/cocreatedb/results/README.md) and [provider references](test/benchmarks/providers/README.md).

### Local benchmark baseline

November 19, 2026; Node 22.16.0, Linux x64, 1,000 objects, five independent runs, 40 measured query samples and 10 warmups. Fresh configuration; median of run metrics.

| Operation | Time |
| --- | ---: |
| Create and index 1,000 | 75.378 ms |
| UUID read p50 | 0.0045 ms |
| Equality read p50 | 0.1102 ms |
| Nested read p50 | 0.1275 ms |
| Range read p50 | 0.2118 ms |
| Update p50 | 0.0318 ms |
| Delete 25 | 0.7866 ms |

These historical measurements were in-process and memory-only, excluding network, workflow and durable storage costs. Historical MongoDB and Redis references are retained separately; they are not controlled equivalent-workload comparisons. No cross-provider performance claim is made.

## Specifications

See the [specifications index](specifications/README.md) for detailed engine contracts, integration designs and outstanding requirements.

## Source structure

```text
src/
├── index.js          Public DB.init and Tree exports
├── runtime.js        Server composition, organization selection and node memory policy
├── persistence/     Standalone Node oplog and filesystem engine
└── trees/
    ├── index.js     Organization Seeds, Tree collections and lifecycle
    ├── manager.js    Own leaves, indexing, queue maintenance and hydration
    ├── planner.js    Stateless query planning
    ├── query.js      Index algebra, ordering and selection
    └── tree/
        ├── index.js    One primary's standalone Tree and persistence port
        ├── execute.js  CRUD on the selected Tree
        ├── context.js   Private context keyed by Tree
        ├── branches.js  Index branches, traversal, hydration and persistence handoff
        └── leaves.js    Living leaves, index entries and leaf residency
```

## Current limitations

Broader data-type support, atomic batches, production authorization, distributed storage coordination and external workflow integration require further development. Document-dependent predicates and container sorting can require payload evaluation; covered queries use indexes before page hydration. Seed constraints are not a substitute for authorization. DB initializes its internal persistence subsystem by default; an injected persistence resource owns its own directory and initialization. Memory acknowledgement does not establish local durability; other backing stores and archival policies require external integration. Detached persistence requires external error handling, ordering and shutdown policies.

## CoCreateJS

CoCreateDB is part of [CoCreateJS](https://github.com/CoCreateJS), the JavaScript project spanning CoCreate Client and CoCreate Server. Independently usable primitives and configurable workflows allow applications to compose the capabilities they need.

Developed by CoCreate LLC. Licensed under AGPL-3.0 (see repository license).

See the [technical whitepaper](whitepaper.md) for the broader architectural vision.

See [Transactions vs. Synchronization](transactions-vs-synchronization.md) for the rationale behind selective, workflow-based coordination.

### Declarative filter evaluation (server)

DB uses the asynchronous `@cocreate/evaluate` API. Pre-evaluation remains
the caller's responsibility. There is no root-level request evaluation stage.

- `filter.evaluate` accepts an Evaluate string or structured AST on reads.
  Native query and search select candidates before evaluation. Only the
  exact boolean `true` includes a candidate; all other results exclude it.
- Each candidate is isolated with native `structuredClone()` and evaluated
  using `evaluate({ executeAST, node, payload })`. The node is the
  cloned object and the payload is the original caller request, including
  when internal selection rewrites its filter.
- Accepted mutations remain in the returned clone. They do not modify the
  stored document, indexes or persistence. Explicit DB operations are
  required for durable changes.
- Sorting, grouping and pagination follow evaluation, including global
  selection across multiple primaries. Projection applies to the selected
  response objects.
- Async expressions are awaited; errors use the existing DB error response.
  Evaluation is rejected for non-read operations. Ordinary reads do not
  incur evaluation cloning.

Stored fields can also opt into server-side read-time evaluation:

```js
{
    total: { $evaluate: { $add: ['$price', '$tax'] } },
    label: '$evaluate("$payload.locale")'
}
```

An exact one-property `$evaluate` object wrapper or a complete `$evaluate(...)`
or `$evaluate(...)` string is executable. Ordinary strings that merely
contain `$evaluate` are unchanged. String wrappers contain an Evaluate
expression (JSON text is parsed as structured AST); object wrappers contain
the AST directly. The existing indexing traversal records executable field
paths on the Leaf's internal Symbol. An exact wrapper has one own enumerable
string key, `$evaluate`, defined as a data property. The complete wrapper is
retained as a terminal indexed value; its AST descendants are not independently
indexed. String expressions retain their ordinary string index value.
Native queries compare stored values without executing expressions. Use
`{ total: { $type: 'evaluate' } }` to select structured wrappers,
`{ total: { $eq: wrapper } }` for structured equality, or ordinary string
predicates for string expressions. Queries on terminal descendants use the
existing residual document predicate. The metadata is serialized beside the document in the existing
Leaf resource envelope and restored with the Leaf; it is not a document field.

Creation, replacement, deletion, rename and array/subtree mutations update
the metadata through Leaf indexing and reconciliation. Expression-only AST
changes still count as document mutations and follow normal revision and
persistence scheduling. Persistence itself remains generic and unchanged.
Hydration restores evaluation metadata directly from the resource envelope.
Envelopes without metadata are not scanned to rediscover expressions; no
legacy expression migration is provided.

Stored fields are resolved on a native `structuredClone()` of each selected
Leaf immediately before response projection. Expressions run sequentially,
receive the same cloned document as `node`, and receive the original caller
payload. They may observe values resolved by earlier paths. The live Leaf,
its indexes and persistence are not changed. Ordinary reads without either
stored fields or `filter.evaluate` keep the existing no-clone path. When both
forms are used, stored fields resolve before `filter.evaluate` on one clone;
the filter still includes only strict boolean `true`. Native query planning,
sorting, grouping and pagination use persisted values for stored-field-only
reads. Computed values do not create indexes or change those operations.
Projection follows resolution. There is no new raw-read option; callers that
need the original expression can inspect the stored Leaf through existing
resource APIs. Native Awareness addresses use the original logical resource
scope and Leaf UUID; evaluation does not rewrite stored identities.

Browser evaluation and performance validation are deferred. Expressions can
access privileged server capabilities. Only trusted expressions should be
executed until external authorization and tenant isolation have been
validated.

### Indexed filtering and sorting

Filters retain the CoCreate Filter/IndexedDB shape: `query`, ordered
`sort: [{ key, direction }]`, `index` (or `startingIndex`), and `limit`.
`limit: 0` is unbounded. Responses report `filter.startingIndex` and the next
`filter.index`. Covered predicates select UUIDs from indexes, order the matches,
and hydrate the requested page. Document-dependent predicates and container
sorting use shared Utils as a fallback. Reads restore only required index paths
and payloads and do not schedule indexing. Active operations protect their
primary Trees from harvesting until completion.

Geospatial predicates use the shared Utils `$geoWithin` operator with a
coordinate field and `$box`, `$radius`, or `$polygon` shape. Coordinates may be
`{ latitude, longitude }`, `{ lat, lng }`, GeoJSON Points, or
`[longitude, latitude]` pairs. Radius distances and thresholds use kilometers.
Sort descriptors may include `near: coordinate` to order by great-circle
distance; ascending selects nearest documents and descending selects farthest.
Distance ordering is applied before index/offset pagination. Radius and box
filters use conservative ranges from existing numeric coordinate indexes when
available, then always apply the exact shared predicate. Polygon filtering and
unsupported coordinate layouts use residual document evaluation.

The standalone Node persistence engine keeps per-Seed, per-worker incoming, process and stage
operation logs. It snapshots accepted bytes before acknowledging handoff and
materializes files independently of Tree residency. Reads consult pending logs
before disk. Tree eviction hands final index operations to persistence. `db.persistence.idle()`
observes pending persistence and awareness work without disabling future operations. CRUD acknowledgement does not promise crash
durability. See
[persistence](specifications/persistence.md).
