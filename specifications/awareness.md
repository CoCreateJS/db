# DB Awareness

Status: the server DB maintains a volatile organization-scoped `awareness` array
through ordinary CRUD. The array is created lazily under the organization's
database. Its documents contain a stable UUID, `serverId`, `leafId` and a list
of local worker IDs. When available, the runtime `server.clusterId` is included
as `clusterId`. One document represents one server and leaf relationship.

## Registration

Successful object CRUD makes the responding server and worker aware of each
returned leaf. Deletes remove the local worker from the relationship and delete
the document when its worker list becomes empty. Awareness records are written,
updated and deleted using normal `db.object.*` CRUD envelopes. Successful
awareness CRUD results and the lazily created array are handed to `server.send()`
so the existing distribution pipeline can deliver them. The awareness array is
not registered as data about itself.

The awareness documents, array leaf and child Tree are memory-only. The Trees
manager keeps their primary Trees resident and excludes their source leaf
records from persistence. The containing Tree's shared derived index metadata
uses the ordinary index lifecycle. Awareness is rebuilt as data is read or
changed after restart.

## Acquisition

An ordinary local UUID read keeps the existing local memory and persistence
path. When that read returns no object, DB queries the local awareness array
through CRUD, asks each listed server/worker through awaitable `server.send()`,
and tries the configured bootstrap peer or a broadcast when no location is
known. Requests are marked to prevent recursive acquisition and have a bounded
three second peer wait.

A returned snapshot is restored with ordinary object create CRUD using its
original UUID and data. This invokes the normal index and persistence lifecycle;
the local server and worker are then registered through awareness CRUD.

## Limits

Acquisition currently applies to direct object UUID reads. When peers return
`updated.on`, DB selects the newest timestamp and declines conflicting
equal-version snapshots; without version metadata, stale-source detection is
not possible. Global query merging and tombstones remain unimplemented. Peer
delivery and correlation remain owned by the existing `server.send()`
implementation. Worker-loss cleanup depends on a CRUD delete reaching the DB;
DB does not change Cluster or IPC lifecycle behavior.
