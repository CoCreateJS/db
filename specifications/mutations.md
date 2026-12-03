# Mutations

## Current

In adaptive mode, each successful create, update or delete applies its mutation to the resident leaves Map before returning its memory acknowledgement. Create does not query persistence to check whether a supplied UUID exists. UUIDs are expected to be unique; collisions discovered locally retain the existing duplicate error behavior. Update and delete may first need to hydrate a cold leaf or resolve a query. Those are pre-mutation lookup costs, not post-ack durability work.

After acknowledgement, indexing reconciles the derived indexes and submits serialized file operations to Persistence. The attached resource owns its queue and exposes pending/in-flight membership. DB submits each request immediately and keeps no storage completion promises or callbacks. Deleted leaves are released per completed index batch after request handoff, independently of either adapter backlog. Adapters handle pending-version coalescing and cancellation. When ownership moves to another server or worker, the DB ownership/election path must cancel the old owner's queued work for that item; the new owner then supplies the winning write. Disk preserves ordering for one file; writes to different files may complete independently. Active operations, indexing and the persistence resource protect the owning Tree. No public flush endpoints exist; `tree.close()` finishes indexing and handoff, without waiting for adapter I/O.

Update applies shared createUpdate to the live leaf, validates identity and values, removes affected index entries, and attaches changed entries. Deferred indexing carries the changed field paths so the Tree reconciles only those entries. A working clone is reserved for stale-date smart merges that need to reconcile incoming and resident values. Direct scalar setValue can move an entry without replacing the leaf. No atomic batch or conflict reconciliation guarantee is made.

```js
{
    execute: 'object.update',
    object: [{ uuid: 'uuid8', '$inc.quantity': 5 }],
    updated: [{ uuid: 'uuid8', root: 'object', quantity: 15 }],
    success: true
}
```

The snapshot is abbreviated; actual updated entries contain the complete resulting leaf, including parent and other fields when present. Existing updates preserve request patch operators for communication and return independent structuredClone snapshots. After indexing, Tree sends the same serialized changes independently to the persistence resource. The resource owns any queueing and snapshot policy; Tree does not keep a persistence journal. `tree.persist()` delegates to the resource's optional `persist()` method. Upsert creation returns a created leaf, not necessarily an updated snapshot. Deletes identify removed leaves.

## Planned

Transform accepted mutation intent when conflict handling requires it; do not advertise rejected changes as applied. Preserve operation identity and original timestamp, explicitly represent removed keys, and handle relative operators exactly once per recipient. Reduce clone/diff overhead without bypassing validation or index maintenance. See [reconciliation](reconciliation.md).

## Creation identity preflight

The public create path preserves caller-supplied UUIDs and generates an ID only
when one is omitted or null. It does not perform an existence preflight against
local persistence. A supplied ID already known in the current worker can still
produce the existing duplicate error; distributed collision resolution is a
separate lifecycle concern.

Supplied UUID checks first use resident leaves, the owning primary's latest
queued leaf operation, and positive membership in an already-resident root
index. The resident index probe never hydrates a branch. A queued write reserves
an ID; a queued delete reports it removed after index cleanup. Pending index
removal still protects deleted identities. Routing also checks resident identities
across the organization's Trees and reserves concurrent supplied-ID creates.

A miss in a cached or partial index does not trigger a storage existence read.
Known `_id` duplicates are rejected from the existing identity map before a cold
`_id` index traversal. Cold reads and old-index lookup for updates/deletes remain
request-dependent acquisition; writes/deletes after indexing remain detached.
