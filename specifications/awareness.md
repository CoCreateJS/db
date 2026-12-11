# Resource awareness

The server DB uses ordinary CRUD to maintain four organization-scoped arrays in `system/awareness`: `roots`, `root`, `branch` and `leaf`. Array names match native persistence kinds directly. Awareness records identify a resource by kind, primary and resource UUID, and record server and worker locations. They are persisted through the ordinary DB lifecycle. Awareness-owned resources and shared ancestor identities are excluded from self-registration.

On a local persistence miss, the DB can query known resource locations and request the resource through `server.send()` using `db.persistence.read`. The receiving adapter reads locally without recursive discovery. Acquired data retains its original identity. The bucket stage can fall back to configured external storage. Awareness is last-known location information, not a guarantee of live availability or distributed consistency.
