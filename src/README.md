# CoCreateDB source API

```js
import DB, { Tree } from '@cocreate/db'

const db = await DB.init(server, { prompt: false, basePath: '/var/lib/cocreate/db' })
// Public DB: config, organizations, persistence, send.
const organization = await db.organizations.get(organizationId)
organization.roots.get()
await organization.roots.execute({ operation: 'set', path, data })
await db.send(payload)
await organization.harvest({ uuid: primaryUuid })

const tree = new Tree()
tree.organizationId = organizationId
tree.persistence = db.persistence
await tree.init(organization.configuration(primaryUuid))
await tree.execute(payload)
await tree.leaves.get(leafUuid)
await tree.leaves.has(leafUuid)
await tree.close()
```

DB initializes `@cocreate/disk` by default, preserving its filesystem/OPFS
implementation and directory defaults. `basePath` maps to `directory`.
`persistence: false` selects memory-only operation. A standalone Tree remains
memory-only until its composer assigns persistence. In Node, `db.availableMemory`
is captured once from the host when the DB starts. Memory thresholds are
percentages of this fixed byte baseline, not total installed RAM.

`db.persistence` is publicly replaceable. Retain or spread the previous adapter
to extend it; assignments reach existing organization contexts, resident Trees
and future Trees. There is no `disk` alias or separate external-read fallback.
An adapter exposes `execute(request)` and `queue`; all file reads return serialized
contents. Paths, UUIDs and JSON formats remain unchanged.

Each primary branch owns an independent Tree and leaf Map. Tree exposes `init`,
`config`, `leaves`, `persistence`, `planner`, `execute`, `setDiskFirst`, `persist`
and `close`. The existing disk-first retention settings work with whichever
persistence resource is attached. Structural configuration belongs to Organization.
Internal branch/range/index APIs are not package-level contracts.

Memory mutations acknowledge before indexing and persistence. Indexing submits
changed files once without waiting for I/O. The adapter owns consolidation,
execution, failures and retries. Deleted leaves release individually after their
index removal and handoff. Closing finishes indexing/handoff, not storage I/O.

Harvesting removes whole Trees when they have no active operations, pending index
work or `persistence.queue[primaryUuid]` entry. It does not traverse branches or
leaves. Telemetry starts harvesting at 75% of the DB startup available-memory
baseline and stops at 50%.
An absent provider adds no blocker; memory-only harvesting discards resident data.
Pruning individual branches/leaves is not implemented.

See [persistence](../specifications/persistence.md),
[architecture](../specifications/architecture.md), and
[indexes](../specifications/indexes.md) for the full contracts.
