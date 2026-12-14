# CoCreateDB source API

The Node entry is `server/index.js`; it composes the DB engine with the standalone
Node persistence engine in `server/persistence/`. The browser entry is
`client/index.js` and uses IndexedDB. `@cocreate/db/tree` exports the platform-
independent Tree engine.

```js
import DB, { Tree } from '@cocreate/db'

const db = await DB.init(server, { prompt: false, persistence: false })
await db.execute(payload)
await db.persistence?.close()
await db.trees.close()

const tree = new Tree()
await tree.init({ uuid: primaryUuid, roots: { object: {} } })
await tree.execute(payload)
await tree.close()
```

DB and Tree send serialized resource operations through
`persistence.execute(payload)`. Persistence snapshots write data when it receives
the request, then owns its operation logs and filesystem lifecycle. DB does not
inspect persistence queues or wait for materialization before releasing memory.
The normal CRUD response acknowledges the in-memory mutation; it does not promise
crash durability. Shutdown closes the persistence resource first to stop and
drain awareness notifications, then closes resident Trees to drain final
indexing handoffs. Persistence remains able to accept those final writes.

The Node persistence engine keeps per-primary incoming and processing oplogs for
each worker. It reads pending log resources before local files and can use known
server awareness, hostname fallback and generic external targets after local
misses. No provider-specific integration is built in; the default target resolver
returns no targets. External writes begin after local materialization confirms the
file contents.

Storage can be disabled with `persistence: false`. Standalone Trees are memory-only
unless their host supplies a persistence object exposing `execute(payload)`.
Memory thresholds describe the DB instance's local Tree residency and are
independent of persistence progress.

See [persistence](../specifications/persistence.md),
[architecture](../specifications/architecture.md), and
[indexes](../specifications/indexes.md) for the contracts.
