# Mutations

## Current

In adaptive mode, each successful create, update or delete applies its mutation to the resident leaves Map before returning its memory acknowledgement. Create does not query persistence to check whether a supplied UUID exists. UUIDs are expected to be unique; collisions discovered locally retain the existing duplicate error behavior. Update and delete may first need to hydrate a cold leaf or resolve a query. Those are pre-mutation lookup costs, not post-ack durability work.

After acknowledgement, indexing reconciles derived indexes and hands serialized file operations to Persistence through `execute()`. Persistence snapshots the bytes, owns oplog state and materializes files independently of Tree residency. DB retains no persistence queue or completion callbacks. Distributed mutation ownership is forwarded through optional `serverId` and `workerId` fields and is applied by Persistence. `tree.close()` finishes indexing and handoff; persistence continues independently, and `persistence.idle()` observes pending work completion.

Update applies shared createUpdate to the live leaf, validates UUID and values, removes affected index entries, and attaches changed entries. Deferred indexing carries the changed field paths so the Tree reconciles only those entries. A working clone is reserved for stale-date smart merges that need to reconcile incoming and resident values. Direct scalar setValue can move an entry without replacing the leaf. No atomic batch or conflict reconciliation guarantee is made.

```js
{
    execute: 'object.update',
    object: [{ uuid: 'uuid8', '$inc.quantity': 5 }],
    updated: [{ uuid: 'uuid8', _tree: 'object', quantity: 15 }],
    success: true
}
```

The snapshot is abbreviated; actual updated entries contain the complete resulting leaf, including parent and other fields when present. Existing updates preserve request patch operators for communication and return independent structuredClone snapshots. After indexing, Tree hands serialized changes to Persistence through `execute()`. Persistence snapshots data and owns operation logs and materialization; Tree keeps no persistence journal. Upsert creation returns a created leaf, not necessarily an updated snapshot. Deletes identify removed leaves.

## Planned

Transform accepted mutation intent when conflict handling requires it; do not advertise rejected changes as applied. Preserve operation identity and original timestamp, explicitly represent removed keys, and handle relative operators exactly once per recipient. Reduce clone/diff overhead without bypassing validation or index maintenance. See [reconciliation](reconciliation.md).

## Creation identity

Object creates preserve supplied UUIDs and generate a UUID when it is omitted or
null. UUID is the only native document identity. `_id` is ordinary application
data and does not participate in identity checks, generation, uniqueness or
immutability.
