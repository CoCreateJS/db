# CoCreateDB browser client

Import the browser client from `@cocreate/db/client`. It uses IndexedDB for local records and indexes, and uses `window.CoCreate.socket` for request transport when that service is available.

```js
import ClientDB from '@cocreate/db/client'

const db = await ClientDB.init()
const scope = { organizationId: 'example', storage: 'dev', database: 'app', array: 'contacts' }
await db.execute({ ...scope, execute: 'db.object.create', object: { score: 85 } })
const page = await db.execute({
    ...scope,
    execute: 'db.object.read',
    filter: { query: { score: { $gte: 80, $lt: 90 } }, limit: 10 }
})
await db.close()
```

`execute` accepts database operations. It enriches the request with the current organization and user when available, executes locally when IndexedDB is available, then calls `window.CoCreate.socket.send()` and awaits its correlated response when Socket is available. If Socket is absent, it returns the local result. When called by Socket for an incoming successful event (`{ send: true }`), it applies the snapshot locally and does not send it back. DB does not import Socket or register Socket listeners. The public client API has no `send()` alias.

Pass `{ localOnly: true }` as the second argument to return the IndexedDB result without sending the request through Socket. The result reflects records currently cached in this browser replica.

Each organization has a root legend. Named ancestors from `storage`, `database` and `array` select separate local Trees as applicable to the target root. Each Tree keeps UUID-keyed leaves and index branches in the same IndexedDB database. A write commits the leaf and its branch changes together.

The default IndexedDB namespace is `DB.client`. Each organization gets separate config and Tree databases under that prefix. Pass `namespace` to `ClientDB.init()` to isolate another browser replica.

Exact equality on an indexed scalar can count matching branch keys and load only the requested page. Other queries use the shared Utils query, search, and sort functions before counting and paging. Response filters include `startingIndex`, `index`, `limit`, and `count`. Offline counts and offsets are relative to the records present locally.

Incoming successful events are applied as snapshots: UUID records are stored and returned deletes are removed without reapplying relative update operators. An older dated snapshot does not replace a newer dated local record. The client does not yet track pending edits or tombstones across reconnects, and this layout does not import the old CRUD IndexedDB stores.

`test/client-indexeddb.mjs` is a browser fixture. Bundle it for the web and load it from a page with a `<pre>` element to see the result.
