# CRUD

## Current request contract

`db.execute(request)` accepts `db.<seed>.<create|read|update|delete>` and the legacy names without `db.`. A response keeps the request's `execute` value and stores result records under the Seed name, such as `object`. DB adds `timeStamp` when the request does not provide one. Supply `organizationId`, `host`, or both to select the organization context. A host-only request resolves the organization through the platform organization records; when both are supplied, they must identify the same organization. If the platform organization ID is supplied without a host, DB uses its configured server host when available.

When the host supports `server.on()`, DB registers `$startsWith('db.')` during initialization and removes it on close. The handler executes requests and returns the result. It skips response envelopes and does not broadcast. Applying an already accepted peer mutation is a separate operation.

`db.execute(request)` executes locally and returns the result to its caller. Socket calls `db.execute(request, { send: true })` to send the result through `server.send`. This transport mode requires a `db.` execute value. `db.execute` remains a local execution alias.

After organization resolution, a matching organization host entry fills missing `storage` and `database` values. Explicit values take precedence. Platform requests may use the configured DB storage/database defaults (`production`/`app` unless configured otherwise). Tenant requests must provide both scope values directly or resolve them from their host mapping; DB returns an error when either is missing rather than silently selecting the platform default. Host matching is case-insensitive.

The Seed must be configured. The target property accepts one object or an array. Ancestor references are supplied by envelope names, including dynamic Seed properties. A UUID can bypass named resolution while respecting supplied constraints. UUID is the only native document identity; `_id` and other application properties are ordinary queryable data. Structural Seeds may also use `name` for named resolution.

DB owns organization resolution. Its startup Seeds initialize the platform context, which DB uses to resolve tenant records and their Seeds. DB does not discover persistence API records during organization resolution. DB initialization options own global engine policy, including memory thresholds; these are not organization settings.

Server modules can call `db.getOrganization({ host })` or `db.getOrganization({ uuid })` directly. It uses the same resolver as `db.organizations.get()` and returns `{ serverOrganization: false, error }` on lookup failure for existing server callers.

Responses preserve envelope properties and return `success`, an `awareness` array of UUID references, and an array under the target Seed. The DB owns reference calculation only; it does not store recipient registrations or deliver messages. Caller-supplied `awareness` is discarded. Failures include `error` messages. No transactional rollback is promised for a multi-object request.

Each returned leaf contributes its UUID. A filtered request also contributes the UUID of the resolved parent branch, including when the filter returns no leaves. This parent is selected by the CRUD Seed: for example, an object query refers to its containing array, while an array query refers to its containing database. Create, update and delete results contribute the parent branch UUID of each affected leaf so branch-aware recipients can receive mutations. A direct UUID read contributes the leaf UUID without its parent branch. References are deduplicated, and `organizationId` remains a separate top-level scope.

- Create: returns created leaves; filters are rejected. Missing named ancestors may be created.
- Read: returns local matching leaves; missing targets may return an empty successful array.
- Update: accepts direct patch fields and `$update` patches at envelope and item level. Item `$update` overrides envelope `$update`, which overrides direct patch fields. Returns complete resulting snapshots under the target Seed and accepted mutations under `$update`, both as arrays on successful updates, including empty arrays. Each generated mutation contains its target UUID; association does not depend on array position. A top-level `$update` array replays explicit UUID mutations instead of accompanying snapshots; replay rejects filters and upsert. A single-input upsert may create a missing target and return that leaf instead. A missing explicit target without a filter or upsert fails.
- Delete: returns removed leaves. Missing matches can yield an empty successful array; structural leaves with children cannot be removed.

Filters use `filter.query`, `startingIndex` (or `index`) and `limit` (default 50; 0 means all). Explicit identities and filter matches are combined. `filter.sort` is an ordered array of `{ key, direction }`, with `asc`/`desc` directions. All sort fields participate before pagination; UUID ascending breaks ties. Search uses Utils `searchData` as a document residual. Responses set `filter.startingIndex` to the applied offset and `filter.index` to offset plus the returned count. Indexed selection and pagination apply to filtered reads, updates and deletes. `filter.isFilter === false` disables filter use. Operator support depends on shared utilities and validated leaf values, not blanket MongoDB compatibility.

DB returns the applied `filter.limit` and `filter.count`. Count is the number of matches before offset and limit, including when the requested page is empty. For an unfiltered request this is the number of records in the requested Seed. Filtered mutations report the match count before applying the page of changes.

### Grouping and projection

`filter.group` accepts a descriptor or an ordered array of descriptors with
`key` and `limit` (default 1, 0 unlimited). Group selection follows query,
search and sorting, and precedes pagination. Multiple descriptors apply
sequentially. The count describes the grouped result before pagination.
Grouping uses the shared Utils equality and path semantics.

`filter.key` projects read responses after pagination. It accepts a path,
an array of inclusion paths, or an object of paths mapped to 1 (include)
or 0 (exclude). Mixed inclusion and exclusion are rejected. Projection does
not change stored records or Awareness references. Projected remote reads
are not ingested as complete client replica snapshots. Mutation requests
with key projection are rejected.

A dotted assignment such as `{ "worker2.pid": 123 }` creates the parent object if it is missing, null, or scalar. If the parent is already an object, the assignment preserves its other fields. A direct assignment to `worker2` replaces the entire value. Timestamp reconciliation still applies to these assignments.

## External workflows

CRUD calls DB then a configurable workflow. Direct UUID reads consult volatile DB awareness after local memory and persistence miss; other remote lookup, authorization and durability workflows remain external. A local empty result is not proof of global absence. Remote create/update/delete routing requires explicit execution ownership; do not blindly race mutations across nodes. See [mutations](mutations.md) and [awareness](awareness.md).
