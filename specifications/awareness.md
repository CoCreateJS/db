# Canonical Awareness

Awareness is organization-scoped DB data used for persisted resource availability and logical client subscriptions. The two arrays have distinct meanings:

- `system / awareness / objects` contains native server and worker holders for materialized resources.
- `system / awareness / clients` contains logical client access and subscription records.

Neither array is a Socket connection registry. Socket owns live connection identity and delivery; Send discovers the applicable records and resolves destinations.

## Resource addresses

Awareness uses the ordinary logical hierarchy, independently of persistence descriptors:

| Resource | Canonical address |
| --- | --- |
| Organization-level Sprout | `{}` |
| Storage Sprout | `{ storage }` |
| Database Sprout | `{ storage, database }` |
| Array Sprout | `{ storage, database, array }` |
| Leaf in organization scope | `{ object: uuid }` |
| Leaf under storage | `{ storage, object: uuid }` |
| Leaf under database | `{ storage, database, object: uuid }` |
| Leaf under array | `{ storage, database, array, object: uuid }` |

Named Sprouts use their logical names. Structural Leaves have their own ordinary UUIDs; they are not identified by a generated Sprout UUID or by a persistence path. Organization identity remains the DB request envelope's `organizationId` (or its resolved host context), not an address property.

Queries match all four address dimensions exactly. A missing component is queried as `{ $exists: false }`, so a Sprout registration does not match its descendants. Persistence requests use their own `kind`, `seed`, `uuid`, `seeds`, and optional path/key descriptor; those fields are not Awareness address fields.

## Native resource registration

Persistence notifications for eligible Sprout and Leaf materialization, successful reads/writes, and deletion use ordinary CRUD against `system / awareness / objects`. Root and Branch resources are internal index structures and do not receive individual registrations. The Awareness Sprout may register itself; individual Leaves in the Awareness hierarchy are suppressed. Shared top-level hierarchy reads are also excluded. Existing recursion suppression prevents registration CRUD from recursively registering Awareness Leaves.

A native record has a DB-generated registration UUID, the applicable resource address, and holder identity:

```js
// Server-level holder
{ storage: 'dev', database: 'app', array: 'contacts', serverId: 'server-1' }

// Worker-level holder
{
    storage: 'dev', database: 'app', array: 'contacts', object: 'leaf-uuid',
    clusterId: 'cluster-1', serverId: 'server-1', workerId: 0
}
```

`clusterId` is optional. A server-level record omits `workerId`; worker 0 is an explicit value and is not equivalent to absence. Persistence registration uses an ordinary exact-identity upsert with `awaitIndex: true`. That completes local index reconciliation but does not make query-then-create atomic. Concurrent upserts may therefore leave duplicate records with the same canonical identity; Send deduplicates equivalent destinations.

When seedCoCreateDB initializes DB with the configured server identity and no worker identity, eligible resources naturally receive server-level records. Runtime worker processes generate their own worker-level records through the same persistence lifecycle. Resident Tree eviction does not mean the persisted resource is unavailable and does not unregister it.

## Logical client registration

The server DB registers eligible logical client access from the resources selected or accepted by ordinary DB execution. Eligibility requires a nonempty client ID and local server/worker identity; peer-origin identity fields are excluded. The originating CRUD response is not held for this detached registration work. Registration upserts use the same exact resource address plus `clientId`, `serverId`, `workerId`, and optional `clusterId`, with `awaitIndex: true` and local-only execution. An absent cluster is matched separately from a specific cluster value.

- Creates and resolved upsert-creates register the containing Sprout.
- Reads register each selected Leaf and its direct parent address where one exists.
- Updates, deletes, and resolved upsert-updates register affected Leaf UUIDs.
- A partially unsuccessful batch registers accepted outcomes only; rejected and unresolved records are excluded. Duplicate addresses are collapsed before registration.
- Awareness-array operations and position reads are excluded. Internal requests without an eligible client ID and peer-originated operations are also excluded by the existing eligibility checks.
- The `clientDisconnected` lifecycle removes records matching the organization, client, and process holder identity.

The browser no longer creates these records or consumes Awareness response metadata. CRUD responses contain no `awareness` selector array.

## Send discovery and routing

Send exposes one public single-payload method:

```js
const holders = await server.send.getAwareness(payload)
```

It performs an ordinary indexed `db.object.read` against `system / awareness / objects` with `limit: 0`, `send: false`, the request organization/host scope, and exact address matching. Direct payloads may include explicit `clusterId`, `serverId`, or `workerId` filters. Omitting holder filters leaves discovery unrestricted. Caller-supplied collection-selection properties do not change the public method's collection.

For DB operations, creates discover the containing Sprout; reads interpret the named Sprout or Leaf in the read payload; updates and deletes discover resolved Leaf UUIDs. Resolved upsert creates/updates arrive through their normalized CRUD operation. An unresolved raw upsert is not treated as an accepted mutation outcome. Mutations of `system / awareness / objects` discover holders of that containing Awareness Sprout, not the registration Leaves.

Logical client discovery is internal to Send and queries `system / awareness / clients` using the same address semantics plus the executing server, worker, and applicable cluster identity. Repeated records are grouped by `clientId`. This does not broaden the public `getAwareness()` API or conflate clients with native holders.

Send deduplicates native records by resolved process destination, excludes the origin, and delivers to terminal resolved destinations without rediscovering native holders there. A server-level holder resolves to the server's base listener while `worker` remains absent in the destination envelope. Worker 0 remains explicit when its record contains `workerId: 0`.

## Limits

- `awaitIndex: true` does not make concurrent registration upserts unique or atomic.
- Send tolerates duplicate holder records by deduplicating equivalent destinations; DB may still store duplicates.
- Multi-record upsert does not guarantee creation of every missing record.
- Named structural renames remain unsupported; supplying an unchanged name on an update is supported.
- Native distributed convergence and reconnect/disconnect ordering remain subject to integration validation.
