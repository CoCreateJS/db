# Seed-to-Sprout persistence migration

The Sprout naming change is a one-time native persistence layout transition. Logical Seed definitions remain in the `seeds` configuration and `organization.db.seeds` API. Resource UUIDs, Seed UUIDs, parent links, Root/Branch/Leaf files, and index contents keep their existing values and hierarchy.

## Requirements

Migrate each local DB directory, configured external persistence target, and Awareness store as one coordinated maintenance operation. Stop application writes and all DB workers first. Drain acknowledged persistence queues and make a backup/snapshot of every target. Do not let old and new binaries write concurrently: the new binary reads only Sprout kinds and paths.

The native file moves are:

- `<org>/seeds.json` to `<org>/sprouts.json`.
- `<org>/<seed UUID>/seed.json` to `<org>/<seed UUID>/sprout.json`.

External resource adapters must rename resource kind `seeds` to `sprouts` and `seed` to `sprout`, preserving organizationId, seed UUID, resource UUID, payload bytes, and all relationships. Awareness records use the persisted resource `kind` in their identity; update `seeds`/`seed` values to `sprouts`/`sprout` without changing organizationId, seed, resourceId, serverId, workerId, clusterId, or path.

Pending oplog entries carry resource kind and the resolved persistence path in their metadata. Drain/materialize all pending operations before migration where possible. If logs remain, quiesce every writer and transform those entries in place: preserve record order, invalidation state, payload, UUID, revision, and other metadata; rewrite only the two kinds and their corresponding `path` values. Do not replay application CRUD or reconstruct indexes. Validate the rewritten log framing and ensure replay destinations resolve to the Sprout paths before restarting.

## One-time procedure

1. Stop all DB processes and block writes to local, external, and Awareness stores. Record the affected organization and Seed UUID inventory.
2. Snapshot all stores, including oplog directories and Awareness data. Drain persistence queues before stopping when the service can do so safely.
3. For each local organization, atomically rename `seeds.json` to `sprouts.json`; for each Seed directory, atomically rename `seed.json` to `sprout.json`. Leave Root, Branch, Leaf, and log directory identities in place.
4. Apply the same identity-preserving resource-kind/path rename to each external adapter. Update Awareness record kinds in place. Do not recalculate or replace resource UUIDs.
5. Transform any undrained oplog metadata as specified above. Keep each entry's payload and relative order unchanged; do not materialize entries by issuing CRUD.
6. Verify one organization Sprout and one Tree Sprout per prior resource, and compare all UUIDs, Seed definitions, parent relationships, Root/Branch references, Leaf records, Awareness identities, and pending log counts with the snapshot.
7. Start only the new DB version. Check cold restoration and representative Root, Branch, Leaf, external, and Awareness reads. Confirm no old filenames or kinds are generated, then re-enable writes.
8. Retain the backup until operational verification completes. Rollback requires stopping the new version and reversing the same path/kind metadata changes from the snapshot; never run both formats concurrently.

Validation should use a copied representative dataset. Production datasets must not be modified as part of this migration test.
