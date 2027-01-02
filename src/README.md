# CoCreateDB source API

The Node entry is `server/index.js`; it composes the DB engine with the standalone
Node persistence engine in `server/persistence/`. The browser entry is
`client/index.js` and uses IndexedDB. `@cocreate/db/tree` exports the platform-
independent Tree engine.

```js
import DB, { Tree } from '@cocreate/db'

const db = await DB.init(server, { prompt: false, persistence: false })
await db.execute(payload)
await db.trees.close()
await db.persistence?.idle()

const tree = new Tree()
await tree.init({ uuid: primaryUuid, seeds: { object: {} } })
await tree.execute(payload)
await tree.close()
```

DB and Tree send serialized resource operations through
`persistence.execute(payload)`. Persistence snapshots write data when it receives
the request, then owns its operation logs and filesystem lifecycle. DB does not
inspect persistence queues or wait for materialization before releasing memory.
The normal CRUD response acknowledges the in-memory mutation; it does not promise
crash durability. During shutdown, close resident Trees to drain indexing
handoffs, then await `db.persistence.idle()` to observe natural completion of
persistence and Awareness work. `idle()` does not close persistence or prevent
subsequent operations.

The Node persistence engine keeps per-primary incoming and processing oplogs for
each worker. It reads pending log resources before local files and can ask Send
to discover native holders by canonical resource address before trying hostname
fallback and generic external targets. The persistence descriptor used for a
resource read remains separate from that Awareness query. No provider-specific
integration is built in; the default target resolver returns no targets.
External writes begin after local materialization confirms the file contents.

Storage can be disabled with `persistence: false`. Standalone Trees are memory-only
unless their host supplies a persistence object exposing `execute(payload)`.
Memory thresholds describe the DB instance's local Tree residency and are
independent of persistence progress.

See [persistence](../specifications/persistence.md),
[architecture](../specifications/architecture.md), and
[indexes](../specifications/indexes.md) for the contracts.

### Position reads

Use `filter.position` with a read to resolve UUIDs to absolute, zero-based positions in the ordinary filtered, sorted, grouped and paginated result. Supply an object keyed by UUID; input values are ignored. The response returns the resolved map in `filter.position`. Missing or out-of-window UUIDs resolve to `null`. The window starts at `startingIndex ?? index ?? 0`, includes at most `limit` results (default 50), and is unbounded from that offset when `limit` is 0. The response cursor remains at the effective starting offset. Projection does not affect positions. Position metadata is not a replica snapshot. Mutation operations do not support this option.

```js
const response = await db.execute({
    execute: 'db.object.read',
    organizationId, storage, database, array,
    filter: { query: { active: true }, index: 0, limit: 50, position: { [uuid]: null } }
})
const position = response.filter.position[uuid]
```
