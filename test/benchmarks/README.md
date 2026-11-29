# CoCreateDB benchmarks

The benchmark layout separates same-fixture provider comparisons from CoCreateDB-only diagnostics. The v3 provider fixture is shared across providers. Current CoCreateDB baselines are listed in [the baseline catalog](providers/cocreatedb/results/README.md).

```text
test/
├── fixtures/lifecycle.mjs                 Shared deterministic fixture definitions
└── benchmarks/
    ├── standard.mjs                       CoCreateDB standard provider-comparison runner
    ├── standard-report.mjs                Standard CoCreateDB report/history writer
    ├── lifecycle.mjs                      Legacy v2 comparison runner
    ├── shared/                             Sizes, expected workloads, progress, child watchdog
    ├── diagnostics/                       CoCreateDB-only range/residency diagnostics
    │   ├── fixtures/residency.mjs          Diagnostic-only fixture; separate from v3
    └── providers/<provider>/               Adapter, configuration, summary and raw results
```

## Standard benchmark

The standard dataset sizes are **10,000, 100,000, and 1,000,000 leaves**. The default is five independent runs per size, 40 measured samples and 10 warmups per latency operation, five-second sustained read/write/mixed windows, and concurrency levels 1 and 8. The v3 fixture, CRUD operations, query predicates, index coverage, validation, and sustained workload definitions are shared across providers and have not been changed by this reorganization.

Run CoCreateDB:

```sh
npm run benchmark:standard
```

The CoCreateDB runner uses the public `DB.init()` entry and sends timed requests through `db.send()` through organization routing to the selected primary's `tree.execute()`. It asserts the thin DB shape, verifies organization routing and independent primary Tree access, and runs direct Tree create/read/update/delete checks after the timed workloads. Queue completion and telemetry are observed through internal diagnostics; request processing uses the public API. Raw metadata records whether the working tree contains uncommitted changes.

Run one 100K public API pass with the standard sustained settings:

```sh
BENCH_RUNS=1 BENCH_INDEX_PROGRESS_MS=10000 \
  npm run benchmark:standard -- 100000
```

The queue observation timeout defaults to ten minutes in the benchmark and can be overridden with `BENCH_INDEX_TIMEOUT_MS`. This does not alter engine scheduling.

Run one standard size for a smoke/correctness pass:

```sh
BENCH_RUNS=1 BENCH_SUSTAIN_MS=1000 BENCH_CONCURRENCY=1 \
  npm run benchmark:standard -- 10000
```

Completion-based work (bulk create/index and finite CRUD samples) runs until all requested records or operations finish. There is no total elapsed-time cutoff. `BENCH_STALL_MS` is an inactivity watchdog, reset by child-process output; it terminates a genuinely stalled run while allowing a slow but progressing 1M workload to complete. Bulk-load progress is emitted in bounded intervals. Sustained throughput remains a separate fixed-duration measurement.

Common settings are `BENCH_RUNS`, `BENCH_SAMPLES`, `BENCH_WARMUPS`, `BENCH_SUSTAIN_MS`, `BENCH_CONCURRENCY`, `BENCH_STALL_MS`, and `BENCH_OUTPUT_DIR`. The standard sizes are enforced by the standard runner; smaller fixture sizes remain available to correctness tests and the separate legacy v2 comparison lane (`BENCH_LEGACY_RUNS`).

Raw trial JSON, manifests and reports are written inside that provider's `results/` directory. Historical runs that used the former shared `runs/` path have been moved without changing their raw measurements. Provider summary history remains append-only in each provider's `results/summary.json`. The provider adapters keep their own database setup and configuration; those differences are documented in each provider README.

## Measurements and comparability

The suite records initialization/readiness, first and bulk creation, create/index throughput, UUID/equality/nested/range/complex-filter reads, updates, deletion, latency percentiles, sustained read/write/mixed throughput, total time, memory, CPU, fixture hash, source revision, correctness status, and provider-specific outstanding work when the adapter exposes it. Sustained concurrency is outstanding requests; a single-process CoCreateDB result does not imply parallel database threads.

The standard provider lane uses the single queued, batched indexing path. The report separates create acknowledgement from the final index drain, and create-plus-index includes both. The standalone indexing-queue diagnostics measure different workloads and should not be compared directly with standard totals.

The standard CoCreateDB lane is memory-only and in-process. Provider lanes use their documented transport, indexing, durability and process boundaries. Compare only matching fixture hashes and operation semantics; retain the provider-specific costs rather than treating the output as a direct ranking. The one-million case is included in standard runs and may fail under a host's memory limit; the manifest preserves failures and stops later sizes only when resource exhaustion makes continuing unsafe.

## CoCreateDB diagnostics

Diagnostic benchmarks are separate from provider summaries and do not alter the standard fixture or its results.

```sh
npm run benchmark:ranges
npm run benchmark:weighted-eviction -- 10000 0.5
npm run benchmark:deferred-indexing -- 10000
npm run benchmark:continuous -- 10000
npm run benchmark:index-lifecycle
```

The diagnostics use `diagnostics/fixtures/residency.mjs`, a richer nested and variable-size fixture that is deliberately separate from the standard provider fixture. Weighted eviction measures index-branch and leaf eviction, disk bytes, hydration, memory and correctness. Deferred indexing measures create, direct UUID read, indexed equality read, update and delete acknowledgement, post-ack index drain, local disk flush, and per-kind leaf/branch/config disk operation counts, bytes and latency percentiles. Create uses generated UUIDs; reads, updates and deletes target those same resident UUIDs. Indexed equality reads sample up to 10K distinct leaves. The benchmark exercises the local Node DB API, not network round trips, client replication or external Persistence. Continuous diagnostics collect mixed CRUD latency, memory samples, policy state, disk usage, swap counters and GC events. `test/weights.test.js` checks ordered weight buckets, lowest-weight selection and skips for candidates touched during an asynchronous eviction. Diagnostic outputs are timestamped under `diagnostics/results/`.

The index-lifecycle diagnostic defaults to one organization, 80 independent primary arrays, and 5,000 records per array. It reports per-second CRUD request/record acknowledgements and all disk adapter operation rates, then measures the overlapping create-and-index lifecycle until all records are acknowledged and `pendingIndexCount` reaches zero. Host-wide average CPU comes from `/proc/stat` across all logical CPUs. Disk operation counts and rates, write bytes, and remaining disk queue items are sampled each second and at the endpoint; the runner terminates without waiting for disk drain. Its current workload is create-only, so read/update/delete phases are explicitly marked not run. These results describe index readiness and outstanding storage work, not completed persistence.

### System capacity benchmark

The system capacity benchmark is a separate versioned fixture and real-worker workload for an end-to-end capacity profile. It measures bulk create acknowledgement latency and records/s, the additional index-drain time, UUID point reads, indexed rank equality reads, update and delete acknowledgement latency and ops/s, a configurable concurrent 25/25/25/25 mixed CRUD window, overall acknowledged request throughput, queue depths, and disk adapter operation counts, bytes, failures and rates during acknowledgement and index-drain windows. It samples whole-host CPU and available memory, primary/worker RSS and heap, per-process CPU, and event-loop delay. The endpoint is taken after the index queues drain; local disk drain is deliberately not awaited, and its pending item count is reported.

Run the default 100K profile (one organization, eight primary arrays, eight workers, 10K point operations per CRUD type):

```sh
npm run benchmark:system-capacity
```

The raw result, run metadata, progress log, and Markdown summary are saved together under `providers/cocreatedb/results/system-capacity-<timestamp>/`. Set `DB_RECORDS`, `DB_GROUPS`, `DB_ORGANIZATIONS`, `DB_WORKERS`, `DB_CRUD_OPERATIONS` (or `all`), `DB_CRUD_CONCURRENCY`, `DB_MIXED_MS`, `DB_MIXED_CONCURRENCY`, and `DB_RANDOMIZE_ARRAYS` to shape a run. `DB_OUTPUT_DIR` selects an output directory. For example, the prior 80-array topology with 25K records each can use `DB_RECORDS=2000000 DB_GROUPS=80 DB_WORKERS=8`; do not use that scale without checking host capacity.

The fixture version is recorded in every result; it is not comparable to the shared v3 provider fixture or older lifecycle reports. CRUD point phases use disjoint slices of loaded records, and the mixed workload uses a separate pool. Disk adapter metrics represent local adapter calls, not external Persistence calls or durable completion. This runner does not currently instrument network request ingress or an external persistence provider. The benchmark is an implementation artifact only until explicitly run; saved reports must include the exact run metadata and source revision when comparing changes.

The default requested memory budget is 25% of detected system RAM, capped at startup by memory available to the OS. It is an adaptive pressure target, not a hard RSS cap: eviction is asynchronous and may lag the workload. The DB mode and response acknowledgement are configured independently. Modes are `adaptive` (default), `disk-first`, and `disk-cache`; acknowledgements are `memory` (default) and `disk`. `disk-first` hydrates and processes requests from local Warm state, then writes and harvests it. `disk-cache` uses adaptive Hot/Warm behavior but clears only its managed Warm cache on startup. A `disk` acknowledgement waits for local writes; it does not select or change the mode. External Persistence acknowledgement is not implemented yet. The query-locality diagnostic accepts `--database-mode=adaptive|disk-first|disk-cache` and `--acknowledgement=memory|disk`. These measurements remain separate from standardized provider timings.

## Selected CoCreateDB baseline

The CoCreateDB result catalog is [`providers/cocreatedb/results/README.md`](providers/cocreatedb/results/README.md). It links to the organized [worker-affinity matrix](providers/cocreatedb/results/worker-affinity/README.md) and [findings report](providers/cocreatedb/benchmark-findings.md), alongside standard provider results and other diagnostics. Historical CoCreateDB runs, including superseded, failed, and stopped attempts, are preserved in their original folders. The 100K standard report is [`standard-2026-11-26T21-11-41.069Z/`](providers/cocreatedb/results/standard-2026-11-26T21-11-41.069Z/). These are mostly single-run observations; compare matched settings and repeat trials before drawing performance conclusions.

The runner also accepts an explicit 200K size (`node test/benchmarks/standard.mjs 200000`). To run the concurrent organization diagnostic, set `BENCH_ORGANIZATIONS` (default 2) and pass the records per organization: `BENCH_ORGANIZATIONS=4 node test/benchmarks/diagnostics/parallel-organizations.mjs 100000`.

The real-worker fixture runner also accepts `DB_WORKERS` (up to 16), `DB_ORGANIZATIONS`, total `DB_GROUPS` arrays, and total `DB_RECORDS`. `DB_RANDOMIZE_ARRAYS=1` uses a deterministic per-organization shuffle to spread each organization's records evenly across its arrays. For example, two million records across 80 organizations, four arrays per organization, and eight workers:

```sh
NODE_OPTIONS=--max-old-space-size-percentage=75 DB_WORKERS=8 DB_ORGANIZATIONS=80 DB_GROUPS=320 DB_RECORDS=2000000 DB_RANDOMIZE_ARRAYS=1 \
  node test-support/worker-db.mjs
```

Each result includes five-second CPU and RSS samples for the primary and every worker. CPU utilization is relative to one logical core. Set `DB_LOAD_ONLY=1` to save a large ingestion/indexing result after queue-drain, placement, and primary-residency checks without running the additional CRUD/harvesting diagnostic operations afterward.

### Query field locality

Run each mode against the same wide fixture and seeded record sequence:

```sh
node test/benchmarks/diagnostics/query-locality.mjs --mode=focused --records=100000
node test/benchmarks/diagnostics/query-locality.mjs --mode=scattered --records=100000
```

By default, each record has 40 queryable fields plus a revision and a variable size payload, and both modes run one equality read per create batch, followed by 12,000 mixed requests after loading. Focused mode queries four fixed fields. Scattered mode selects from all 40. Both modes select records from the same broad set so the comparison isolates field choice. Set `--focused-fields` to 1–4, `--fields` to change fixture width, `--requests` to change the steady phase length, or `--leaf-size` to compare leaf capacities with branch capacity fixed at 1,024.

The diagnostic uses the composer’s node-wide memory policy and reports Hot leaves, Warm leaves, and Warm index branches with their read/write counts. Adaptive mode offloads under memory pressure; disk-first uses local Warm state per request and harvests it after processing. The independent acknowledgement setting controls whether the call returns after the Hot mutation or waits for local Warm writes. Results contain RSS, operation latency, and index branch reads and writes by field. The diagnostic also reports total and Warm index entries per field after growth and before a point query verifies that a previously unused Warm index branch can reload. Reads are attributed to the synchronous CRUD path or background processing. Use `BENCH_OUTPUT_DIR` to place the result and temporary DB files outside the checkout. Run Node with `--expose-gc` to sample whether offloaded entries are still reachable and report heap and RSS after a final forced collection. The forced collection runs after the timed workload.

Memory policy instrumentation uses node-wide used-memory percentages, matching
Telemetry's contract. On Linux the benchmark uses `MemAvailable` so reclaimable
page cache is accounted for. Process RSS and heap are reported separately and
are not used as a DB memory allocation. Results from the earlier allocation
policy remain historical measurements and should be identified when compared.

### Worker execution comparison

```sh
node test/benchmarks/diagnostics/workers.mjs 10000
```

Runs the same deterministic 10K fixture across four primary tables in one
organization, first with one execution worker, then with two. Both use an
orchestrating primary and the existing CoCreate Cluster IPC implementation
(`@cocreate/cluster/src/send/ipc.js`, available in the development workspace).
No mock transport or new IPC implementation is used. Workers are ready before
DB traffic; this does not test production cluster startup ordering.

The fixture asserts stable round-robin placement, zero primary-local Trees,
worker ingress, query/sort/pagination, CRUD and organization isolation, worker-local
harvesting, pending-storage protection, stop-at-50% controls and selective cold reads.
Explicit asynchronous queue diagnostics establish completion outside CRUD.
Reports include acknowledgement wall time, create-and-index wall time, process
memory samples and matching fixture hashes. One sample per worker count is an
architectural check, not a scaling claim or a comparison to the old one-table
standard baseline. Set `BENCH_OUTPUT_DIR` to select the output directory.

### Independent disk queue timing

Current runners distinguish index readiness (`createAndIndexMs`) from disk/Persistence completion (`createAndStorageMs`). The internal `pendingIndexCount` excludes storage; `pendingDiskCount` includes pending and in-flight file operations until the storage batch completes. Tests that require saved files or harvesting eligibility use `waitForIdle`; reads never call either observation helper. Historical results are unchanged. A matched 10K comparison is in [disk-queue-10k-2026-11-27T16-05-15](providers/cocreatedb/results/disk-queue-10k-2026-11-27T16-05-15/report.md).

## Independent worker DB instances

The current runtime executes each DB instance locally. Historical orchestrator diagnostics (`test-support/worker-db.mjs` and its worker-placement runners) remain preserved for the `WorkerDB` checkpoint and its reports; they target the previous IPC topology. The current regression fixture `test-support/local-db-fork.mjs` exercises complete local CRUD, indexing and storage in three independent processes. Standard local benchmarks retain the current index/disk queue behavior.

The `diagnostics/worker-affinity.mjs` benchmark starts a dynamic number of independent Node worker processes. Its driver does not initialize DB. Each worker initializes one local DB instance, owns exactly one organization, and receives all requests for that organization. The worker count defaults to `availableParallelism()` and is capped at the available logical CPU count; total records are distributed evenly. Example: eight workers and one million records total yields 125,000 records per organization. The same total with two workers yields 500,000 per organization:

```sh
node test/benchmarks/diagnostics/worker-affinity.mjs --workers=8 --total-records=1000000
node test/benchmarks/diagnostics/worker-affinity.mjs --workers=2 --total-records=1000000
```

By default the real local disk adapter is attached. Index readiness waits only for the index queue; pending persistence queue items and adapter operation counts are sampled separately at index-ready. In local mode, worker processes also count filesystem calls and bytes under their persistence directories after queue coalescing, separate from the adapter's submitted requests. These file-level counters are not block-device or EBS I/O. Results report bulk-create acknowledgement, index drain, per-worker affinity and memory, host CPU, pre-coalescing adapter activity, post-coalescing filesystem activity, and CRUD create/UUID read/indexed read/update/delete throughput. CRUD samples default to 10,000 per operation per organization and can be set with `--crud-operations=N` or `BENCH_CRUD_OPERATIONS`. Set `--crud-operations=0` to end the workload at initial index-ready, without running extra CRUD samples; the persistence backlog is recorded at that point and is not drained. During a run, `phase-snapshots.json` is refreshed every five seconds and on SIGINT, preserving acknowledged record count, index queue depth, persistence queue depth, I/O counters, and worker memory so a stopped run still has partial results.

With persistence enabled, LFU harvesting starts at `memory.harvestAt` (75% by default) and continues until pressure falls to `retainAt` (50%). Each worker records the fixed host available-memory byte count captured when its DB instance starts. The telemetry `memory.max` sample is expressed against that baseline, so these percentages describe consumed memory relative to startup headroom rather than total physical RAM. Admission rejection starts separately at `memory.rejectAt` (85%) and remains active until utilization falls to or below `memory.resumeAt` (80%): `DB_CAPACITY_EXCEEDED`, with `retryable: true` and the observed/rejection-threshold percentages. The worker-affinity fixture accepts `--memory-reject-at=N` and `--memory-resume-at=N` for benchmark-only admission threshold overrides; the selected values and startup baselines are saved in each report.

Worker-affinity ingestion remains continuous. Periodic checkpoints observe acknowledgements, index and persistence queue depths, memory, CPU, harvesting, and persistence progress; they do not pause the producer. Only a retryable DB capacity response backs off that worker's current request. The requester retries every 3,000 ms, with no jitter or exponential increase. The fixture's per-process V8 heap cap is recorded separately from the DB memory baseline. A production startup policy must calculate a node-wide heap budget once and divide that budget among DB worker processes; applying a 75% heap setting independently to each process would multiply the intended node budget.

Set `BENCH_PERSISTENCE_ROOT` to direct the worker-affinity fixture's local Disk adapter to an explicit directory. The DB already prefixes persistence paths with the URL-encoded organization ID, so a root such as `/mnt/efs/db/CoCreateDB` stores each organization's files under its own directory. Explicit roots are retained after the run; only fixture-created temporary directories are removed.

On a capacity signal, the fixture waits 3,000 ms and retries the same batch operation ID until acknowledged or interrupted. A bounded per-worker ledger makes the mutation idempotent across timeouts and retries. If a request times out, the fixture asks the worker for the operation's status before retrying; unresolved outcomes are reported as unknown and make the run incomplete. Request, heartbeat, no-progress, index-drain and optional observation limits can be configured independently with the `BENCH_*_TIMEOUT_MS` variables or their command-line options. A run stopped by an observation limit records incomplete recovery state; index readiness remains the default endpoint and persistence drain is optional.

## Adapter-owned storage queues

The Disk resource now owns the write queue; DB sends serialized changes independently to Disk and Persistence. Both adapters expose `execute` and `queue`. `pendingDiskCount` remains an internal outstanding storage-request metric (including Persistence completion), not a count of physical file writes. Use the adapter maps to inspect resource membership. Instrumentation wrappers must expose the wrapped adapter's `queue`. A local 10K smoke run is recorded in [adapter-queues](providers/cocreatedb/results/adapter-queues-10k-2026-11-27T22-41-10/report.md).

## Disk coalescing and I/O accounting

Run `node test/benchmarks/diagnostics/disk-coalescing.mjs` for the 10K fixture plus 1K individual create/update/delete phases across seven sequential concurrency/thread-pool cases. It counts actual filesystem writeFile/rename calls after queue coalescing, separately from adapter submissions and superseded requests. Production Disk code is not instrumented or changed. The [investigation report](providers/cocreatedb/results/disk-coalescing-2026-11-27T23-35-55.911Z/report.md) includes phase counts, raw results, device observations and buffered-I/O limitations.

## Worker-affinity report boundaries

Worker-affinity results separate `diskRequestsAtIndexReady` / `diskRequestsAtEnd`
from `filesystemAtIndexReady` / `filesystemAtEnd`. Submitted requests and bytes
are measured at DB→Disk before coalescing. Replaced/cancelled counts come from
explicit adapter responses. Filesystem tables separate started/completed write
calls, completed payload bytes and published renames after coalescing; they do
not measure EBS IOPS or fsync durability. Outstanding writes are never labelled
as eliminated. In-memory index readiness/catch-up remains a separate metric.
The engine has no harvest/reload benchmarking hooks. The fixture measures request
acknowledgement time and samples resource/storage state externally; it does not
enumerate and serialize a Tree's leaves or branches during harvesting, or retain
per-item harvest/reload correlation maps. Historical reports containing those
metrics include diagnostic overhead that current runs no longer incur.
The workload-end snapshot is before shutdown drain. Original reports/JSON retain
their original field names.

## Creation UUID source and persistence controls

The worker-affinity fixture supplies deterministic `uuid` and `_id` values by
default. Consequently a fresh 600,000-record real-Disk run can perform 600,000
`leaf.access` calls (300,000 per worker with two workers): externally supplied
UUIDs require an awaited existence check when memory/index/queue state cannot
establish identity. For missing files, those filesystem access calls reject with
ENOENT, which Disk translates into `has: false`; these are expected misses.

Use `--id-mode=generated` (or `BENCH_ID_MODE=generated`) to exercise DB-assigned
UUIDs. The worker clears the fixture UUID to `null` immediately before `DB.send`,
keeping the transport payload and input shape comparable. DB assigns the UUID;
`_id` remains supplied in both modes. The source fixture hashes are computed
before this transformation. Worker counters and correctness assertions verify
which UUID source DB actually received; follow-up CRUD uses the returned IDs.

```sh
node test/benchmarks/diagnostics/create-identity.mjs --total-records=600000 --workers=2 --crud-operations=100
```

This runs six fresh-process cases sequentially: supplied/generated UUIDs with
`BENCH_PERSISTENCE=disabled`, `noop`, and `local`. The two no-I/O modes are run
before local-Disk cases. Each case has 600K base records total, two organizations,
batches of 1,000 and 100 samples per CRUD operation per worker. Default Disk
concurrency and the worker heap limit remain unchanged. No-op retains the
persistence-backed index tier, serialization and handoff accounting while
removing file I/O and its backlog; disabled omits that tier. These controls are
not interchangeable and do not provide an exact additive cost decomposition.
Set `BENCH_OUTPUT_DIR` to choose the matrix directory.

Per-case JSON reports leaf existence request counts, total/max request latency,
actual filesystem calls, host busy/I/O-wait samples, worker CPU, memory/GC and
pending persistence at index-ready and workload end. Existence latencies overlap
within batches and include CPU/event-loop scheduling; their sum is not elapsed
wall time or disk service time. A passed run validates memory/index CRUD and
ends without requiring the persistence queue to drain.

Routine one-second resource samples and five-second checkpoints now use queue
group totals instead of enumerating every pending leaf/branch. Detailed
per-kind queue counts are measured only at explicit phase boundaries.
`queueBreakdownMeasured: false` marks lightweight snapshots. Historical runs
that scanned the full queue each second have additional profiling overhead;
compare the matched cases from this matrix rather than attributing differences
from historical reports entirely to DB changes.

Periodic and explicit phase checkpoints share one serialized writer. This avoids
the previous temporary-file rename race at phase transitions. Set
`BENCH_CHECKPOINT_MS` to change the diagnostic interval (default 5,000 ms); the
short-interval regression exercises overlapping checkpoint requests. Interrupted
or failed reporting pilots are retained separately and excluded from comparisons.
