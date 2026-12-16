# Indexes and query execution

## Stored structure

Each primary branch owns field/type index trees. Each Tree's `indexes` configuration stores Root directory references with the field key, value type, UUID, count and bounds for planning. Its primary UUID is already fixed by the owning Tree. Looking up a Root directory reference does not hydrate the branch. UUIDs identify leaves directly. Flattened scalar paths, including explicit array positions, are indexed. Empty arrays and objects have separate type buckets so they remain distinct from absent fields for predicates and ordering.

Stored terminal branches contain indexed values and leaf UUIDs. Routing branches contain child UUIDs, bounds and counts. Reading a branch reconstructs index entries without loading its document payloads. Branch capacity defaults to `branch: { length: 1024, bytes: 0 }`; Root capacity defaults to `root: { length: 5120, bytes: 0 }`. Zero disables the corresponding threshold. At least one threshold must be enabled. Either enabled threshold can trigger the same midpoint split during reconciliation. Byte capacity uses the last observed serialized size, not a strict file-size limit. Splits and removals maintain routing references; configuration preserves the current top Branch UUIDs for hydration.

## Planning and selection

`tree.planner(branch, query, filter)` is a replaceable stateless function. The internal primary-branch resolver supplies Root directory references for the primary branch without loading the index branches. The planner returns one `kind: 'query'` plan containing its target Seed, primary scope, fields, query expression, sorting and pagination. Expression nodes describe fields, AND, OR, NOT, all/none, or document residuals. There is no compatibility path for the former single-candidate plan.

The internal `getLeaves(plan)` executor evaluates index values and UUIDs. AND intersects identity sets, OR unions and deduplicates, and NOT/NOR use the scoped Seed index as the complement universe. Scalar comparisons use Utils `queryData`; bounds narrow scans only where they preserve its type/coercion semantics. Missing fields and null remain distinct. Covered unsorted plans stream matching UUIDs and probe other indexes, stopping at the page boundary. Explicit sorting collects the necessary candidate values before applying ordering and pagination. Filtered mutations collect matching UUIDs before changing documents so index movement cannot change their own traversal.

For covered queries, multi-field ordering uses indexed values in the order given by `filter.sort`. UUID ascending breaks ties for explicit sorting. Without a sort, results follow the chosen index traversal order. Offset and limit apply after membership and ordering. Only the selected documents are hydrated. Fields and branches unrelated to the query/sort are not initialized merely to describe the primary branch.

Nonempty container predicates, whole-document predicates and search can require residual evaluation through shared Utils. Container sorting may also require document values. Such plans can hydrate additional candidates before filtering/sorting and pagination; they must not claim index-only coverage. Fully covered, settled candidates are not queried against their document payloads a second time.

Geospatial predicates retain an exact residual check. Radius and box filters
also derive conservative numeric ranges for existing indexed latitude and
longitude paths (including `lat`/`lng`, `latitude`/`longitude`, GeoJSON Point
coordinates, and coordinate pairs). Date-line ranges split into two longitude
intervals; polar-reaching radii use the full longitude range. These candidates
are intersected or unioned through the normal index algebra, and the exact
predicate always runs afterward. Polygon filters currently use residual
evaluation. Distance sorting reads the coordinate value, orders the full
eligible candidate set, and applies offset and limit afterward. No specialized
geospatial index is introduced.

Grouping, weighted aggregation, geographic centroids, density analysis,
geometry intersections and clustering are later capabilities. They should
compose the shared distance and containment primitives with a deliberately
specified aggregation contract rather than add overlapping query engines.

Reads use the currently indexed view and never drain or wait for indexing. Pending payload mutations may be newer than their indexed entries; those payload predicates are rechecked before returning the document. Ordering is still based on the index view, not a transactional snapshot. Unindexed creates need not appear yet.

## Hydration and mutation

Persistence reads bind live leaf behavior and lazy index lookup; they do not enqueue reconciliation. Index-branch restoration creates UUID/value references and only links a document if it is already resident. A cold UUID read does not restore all its columns or neighboring documents. Hydration does not echo writes or add index work.

Before mutating a cold document, affected old index entries are attached by field value and UUID. Scalar updates resolve only their affected paths. Complex updates and deletion can require all affected old entries. The ordinary queued indexer then removes old positions and inserts new ones. Reading a saved tree does not rebuild it.

## Harvesting and active operations

Node telemetry signals harvesting at 75% node memory and stops it at 50%. Each worker ranks its own primary Trees by weight; there is no global weight collection. The Tree owns reconciliation; Persistence owns handed-off bytes and materialization. Persistence progress does not affect Tree eligibility. An absent adapter adds no storage blocker; DB does not track completion promises. Indexing continues independently. Active requests and query iterators protect their own engine; counts release in `finally`, including errors and early iterator closure.

An eligible Tree has no active operations or unfinished storage/indexing. The owning worker deletes its execution registry entry while organization placement remains stable, without traversing indexes or leaves. Nested tables are independent engines and remain available. Saved files/configuration UUIDs support selective hydration into a fresh engine. See [architecture](architecture.md) for residency and retention policy.
