# CoCreateDB — Performance and Scalability

Benchmark report · November 2026

CoCreateDB is a storage-agnostic JavaScript database engine designed to separate document and index processing from physical persistence. This report characterizes its performance across record densities, worker counts, persistence modes and memory-pressure conditions.

## Executive summary

- Bulk creation and indexing reach approximately **2,500–3,500 records/s/core** without physical persistence under favorable conditions.
- Local persistence typically sustains **1,600–2,100 records/s/core** during bulk ingestion before severe memory pressure.
- The highest observed ingestion productivity occurs at **50,000–200,000 records/core**. Higher densities remain viable, but increase memory and persistence pressure.
- Engine throughput scales nearly linearly from two to four workers at matched density. Local persistence was tested through eight workers.
- One million records were successfully acknowledged and indexed on a two-core, 8 GB machine with both local and no-op persistence, including repeated capacity recovery.
- Earlier admission control provides operational headroom. An 80% rejection threshold with 75% resumption is the provisional baseline, not a proven universal optimum.

These figures describe bulk creation with indexing, not arbitrary CRUD throughput, guaranteed sustained disk throughput or maximum database capacity.

## Benchmark methodology

The driver has no database. Each worker initializes its own database instance, owns one organization and processes requests sequentially; workers operate concurrently. The tested hosts have two, four or eight logical CPUs and approximately 8, 16 or 32 GB RAM respectively. Bulk requests contain 1,000 records. Recent runs supply deterministic UUIDs. Earlier runs differ in implementation revision, UUID configuration and instrumentation.

Three persistence configurations are distinguished:

| Mode | Behavior |
| --- | --- |
| Disabled | No local persistence tier; measures processing without adapter work. |
| No-op | Adapter accepts/completes requests without physical I/O; retains adapter overhead but does not retain durable data. |
| Local | Real local filesystem persistence, including asynchronous queued writes and coalescing. |

Create + index throughput is calculated as records divided by elapsed time until all in-memory indexing completes. Per-core throughput divides this by assigned workers/logical CPUs. Acknowledgement throughput is reported separately where relevant. Index readiness does not imply persistence completion. The default benchmark captures remaining storage work and stops without draining it; temporary fixtures are removed.

## Record density and throughput

Representative observed create + index results on two-worker hosts, selected from the later successful runs (not averages or a single controlled revision):

| Records/core | Total records | Without physical I/O, s | Records/s/core | Local, s | Records/s/core | Retained throughput |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 50,000 | 100,000 | 14.11 | 3,545 | 24.93 | 2,006 | 56.6% |
| 100,000 | 200,000 | 29.37 | 3,405 | 49.91 | 2,004 | 58.9% |
| 200,000 | 400,000 | 66.48 | 3,009 | 107.58 | 1,859 | 61.8% |
| 300,000 | 600,000 | 104.31 | 2,876 | 166.81 | 1,799 | 62.5% |
| 400,000 | 800,000 | 148.59 | 2,692 | 247.58 | 1,616 | 60.0% |
| 500,000 | 1,000,000 | 192.05 | 2,604 | 809.06 | 618 | 23.7% |

The first two no-I/O points use disabled persistence; subsequent points use no-op. The million-record points use the best observed no-op run and the later successful local run without swap. Earlier local runs were slower; the table is an observed performance envelope, not a controlled causal experiment.

```mermaid
xychart-beta
    title "Bulk create + index throughput by record density"
    x-axis "Records per core (thousands)" [50, 100, 200, 300, 400, 500]
    y-axis "Records/s/core" 0 --> 4000
    line [3545, 3405, 3009, 2876, 2692, 2604]
    line [2006, 2004, 1859, 1799, 1616, 618]
```

First line: without physical I/O. Second line: local persistence. The categorical chart spaces density labels equally; the table contains exact densities.

The no-I/O curve declines gradually as density increases. At 200,000–400,000 records/core, local persistence retains approximately 60–63% of no-op throughput. At 500,000 records/core, physical persistence and capacity recovery dominate elapsed time. This is a workload-specific capacity cliff, not a maximum supported database size.

## Worker scaling

| Workers / logical CPUs | Nominal RAM | Initial records | Records/core | Mode | Create + index time (s) | Total records/s | Records/s/core |
| ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: |
| 2 | 8 GB | 400,000 | 200,000 | No-op | 66.48 | 6,017 | 3,009 |
| 4 | 16 GB | 800,000 | 200,000 | No-op | 66.96 | 11,948 | 2,987 |
| 2 | 8 GB | 400,000 | 200,000 | Local | 107.58 | 3,718 | 1,859 |
| 4 | 16 GB | 800,000 | 200,000 | Local | 98.36 | 8,133 | 2,033 |
| 4 | 16 GB | 400,000 | 100,000 | Local | 46.95 | 8,519 | 2,130 |
| 8 | 32 GB | 400,000 | 50,000 | Local | 25.29 | 15,816 | 1,977 |

At matched density, doubling workers from two to four increases no-op throughput by 1.986×, retaining 99.3% of per-core productivity. The eight-worker local run reaches approximately 15,800 records/s at index readiness. It does not prove eight-core no-op scaling or sustained disk throughput: the density differs and 582,277 disk requests remained pending at index readiness.

Worker affinity distributes independent organizations across cores. Adding cores increases processing capacity, but workers sharing a disk also share its I/O capacity. Adding nodes can distribute CPU, memory and storage pressure together, provided workloads and storage paths are actually distributed.

## Persistence and the storage bottleneck

A database record operation is not equivalent to a filesystem operation or a block-device I/O. A create can generate a document write, multiple index branch updates and configuration updates. Repeated updates to the same pending branch can be coalesced before physical writing.

The working local storage budget is approximately 3,000 IOPS per machine. This is a planning assumption, not a measured equivalence to 3,000 document writes/s. Actual device throughput depends on request sizes, caching, metadata operations, renames, durability requirements and competing workloads.

For example, two workers producing 3,000 records/s/core can generate 6,000 records/s before accounting for index write amplification. If persistence cannot keep pace, pending work grows. A queue absorbs bursts but cannot eliminate a sustained arrival/service-rate imbalance.

The eight-worker local run (400,000 initial records followed by CRUD) submitted approximately 8.87 million logical branch writes, of which about 8.58 million were superseded; 292,776 completed filesystem branch writes remained, a roughly 96.7% reduction in branch write count. Coalescing is therefore a major optimization, but outstanding work is not eliminated work.

### Storage independence and provider limitations

CoCreateDB separates engine processing capacity from persistence service capacity. The no-op benchmarks establish the engine and adapter-processing baseline without physical I/O; local benchmarks measure the interaction of that engine with one particular storage configuration. Neither defines a universal storage-backed throughput ceiling.

| Storage layer | Primary constraints |
| --- | --- |
| Engine and memory | CPU, working-set size, indexing, serialization, harvesting and garbage collection |
| Persistence adapter | Queue management, concurrency, batching, coalescing and completion semantics |
| Local or attached block storage | Provisioned IOPS, bandwidth, latency, filesystem overhead and competing I/O |
| Network filesystem | Service throughput, operation rates, network latency and concurrency |
| S3-compatible object storage | Provider request rates, PUT/GET/DELETE latency, bandwidth, throttling, quotas and per-request costs |

Object storage request rates are not directly equivalent to block-device IOPS. Providers may scale request capacity differently across buckets, prefixes, accounts or service tiers. Their operation limits and pricing must be evaluated independently. No object-storage or network-filesystem performance results are claimed by these local benchmarks.

For capacity planning, a useful approximation is:

`Sustainable record throughput <= min(engine throughput, storage service rate / effective storage operations per record)`

This assumes comparable operation units and a stable workload; bandwidth, latency, concurrency, memory and durability requirements may impose additional constraints. Effective storage operations per record must be measured after batching and coalescing, rather than inferred from logical index mutations.

For example, an eight-core engine operating at the planning baseline of 3,000 records/s/core can produce 24,000 records/s before physical persistence constraints. A shared device budget of 3,000 IOPS does not automatically increase with worker count. Faster storage, independent storage paths, or a provider with higher effective request capacity can raise the persistence ceiling, subject to adapter and engine overhead. Queuing permits temporary ingestion above the storage service rate, but sustained imbalance increases pending work and memory pressure, delays safe harvesting and eventually triggers admission control.

The objective is to preserve the engine's processing capability while selecting and optimizing persistence independently. Local disk results are measurements of a particular deployment, not intrinsic limitations of CoCreateDB or predictions of bucket performance.

### One million records: local persistence comparison

| Metric | Earlier local + swap | Later local without swap |
| --- | ---: | ---: |
| Admission / resume | 90% / 85% | 80% / 75% |
| Create + index time | 1,078.24 s | 809.06 s |
| Effective acknowledgement records/s | 956.1 | 1,237.0 |
| Active records/s/core (reported) | 717.9 | 1,881.1 |
| Average CPU | 62.32% | 76.27% |
| Peak aggregate worker RSS | 5,927.5 MiB | 3,796.1 MiB |
| Completed filesystem writes | 846,339 | 1,378,984 |
| Filesystem writes/s during ingestion | 756.4 | 1,705.0 |
| Completed payload | 762.48 MiB | 1,254.47 MiB |
| Remaining persistence entries | 684,622 | 153,957 |
| Successful recoveries | 3 | 7 |
| Failures | 0 | 0 |

The later run completes indexing in 25% less time, performs 62.9% more filesystem writes and leaves 77.5% less outstanding work. It also reduces peak worker RSS by 36%. Both swap and admission settings changed, so the improvements cannot be attributed to swap alone.

Swap can compete with persistence when both use the same device. Paging may also delay access to active heap data even when storage paths are independent. These are plausible mechanisms, not directly isolated by these reports. Dedicated storage paths or network persistence require separate benchmarks.

## Memory and recovery lifecycle

```mermaid
flowchart TD
    A[Accept create request] --> B[Create documents and update indexes]
    B --> C[Queue persistence]
    C --> D[Coalesce pending writes and persist]
    D --> E[Persisted entries become eligible for safe harvesting]
    E --> F[Harvest selected leaves and branches]
    F --> G[Garbage collection reclaims unreachable allocations]
    B --> H{Admission pressure?}
    H -->|No| A
    H -->|Yes| I[Reject new work with retryable capacity signal]
    I --> J[Continue persistence and memory recovery]
    J --> K{Resume threshold reached?}
    K -->|No| J
    K -->|Yes| A
```

Persistence makes entries eligible for safe eviction; harvesting removes retained references; garbage collection reclaims unreachable allocations. Serialization and queued writes can temporarily increase memory usage. RSS may not immediately decline after heap reclamation. A real persistence adapter must satisfy the required durability contract before entries can safely be discarded.

CoCreateDB's tree can retain active index data and harvest less-used entries, allowing the working set to differ from the total stored dataset. The benchmark validates repeated recovery during ingestion, not arbitrary-size retrieval or the superiority of a particular eviction policy.

Capacity rejection is a normal retryable lifecycle signal, not an unrecoverable failure. The requester retries the same operation. Network admission control can proactively defer or redirect work; the database remains the final safeguard. Existing persistence and recovery work must continue while new allocations are restricted.

## Admission thresholds and retry strategies

All five runs below use one million records, two workers, no-op persistence, and a 75% harvest threshold. Throughput is acknowledgement-based.

| Reject / resume | Retry strategy | Effective records/s/core | Active records/s/core | Create + index (s) | Pressure wall (s) | Peak host RAM | Recoveries |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 80% / 75% | Exponential, R1 | 2,604 | 2,816 | 192.05 | 14.43 | 89.17% | 2 |
| 80% / 75% | Exponential, R2 | 2,237 | 3,062 | 223.53 | 60.18 | 88.25% | 2 |
| 80% / 75% | Fixed 3s | 2,301 | 2,674 | 217.37 | 30.35 | 88.46% | 2 |
| 85% / 80% | Exponential | 2,370 | 2,819 | 211.03 | 33.62 | 90.99% | 2 |
| 90% / 85% | Exponential | 1,745 | 1,745 | 286.64 | 0 | 91.37% | 0 |

All five passed with no unexpected worker exits or unrecoverable failures. The highest effective throughput is 5,208.4 records/s at 80% rejection, 75% resume and exponential retry starting at two seconds with ±20% jitter. The highest reported active throughput is 6,123 records/s in the second 80% run.

The three 80% runs average approximately 2,381 effective and 2,850 active records/s/core. The single 85% run is close to this effective average. The 90% run has zero retries but substantially lower throughput, consistent with earlier admission control helping recovery. Peak memory can overshoot admission thresholds; thresholds are not hard memory caps.

Active throughput divides all acknowledged records by wall time excluding reported pressure intervals. Because workers can overlap, it is not a direct measure of CPU execution time or throughput exclusively outside pressure. Fixed retry intervals bound scheduled retry delay, but have not yet demonstrated superior average throughput. Telemetry-driven resumption may avoid waiting after capacity becomes available.

The best no-op run harvested 766,006 leaves and 402,947 branches (approximately 1,105 MiB of estimated serialized payload). The fixed-retry run harvested 933,006 leaves and 493,917 branches (approximately 1,348 MiB). These are serialized payload estimates, not measured heap reclamation. No-op storage does not validate reloads; local reload correlation is bounded, so zero recorded reloads is not proof of zero actual reloads.

## Individual CRUD performance

Bulk ingestion should not be confused with individual request throughput. Earlier full CRUD runs used one outstanding request per worker and sequential phases. The following are aggregate acknowledgement operations/s, not per-core rates or concurrent mixed-workload rates.

| Workers | Initial records/core | Mode | Create | UUID read | Indexed read | Update | Delete |
| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 2 | 100,000 | No-op | 310 | 5,941 | 3,067 | 1,774 | 422 |
| 2 | 200,000 | No-op | 276 | 5,397 | 2,304 | 1,513 | 325 |
| 2 | 300,000 | No-op | 253 | 5,573 | 1,501 | 1,840 | 332 |
| 2 | 100,000 | Local | 113 | 843 | 614 | 335 | 373 |
| 2 | 200,000 | Local | 55 | 461 | 435 | 362 | 121 |
| 4 | 100,000 | Local | 290 | 4,005 | 2,772 | 1,611 | 474 |
| 4 | 200,000 | Local | 80 | 2,725 | 1,612 | 967 | 139 |
| 8 | 50,000 | Local | 440 | 9,669 | 2,826 | 3,313 | 927 |

Earlier CRUD runs include different persistence backlogs, harvest behavior and implementation revisions. For an equal-count sequential CRUD workload, the two-worker no-op runs yield approximately 751, 626 and 599 combined operations/s at 100k, 200k and 300k records/core respectively (about 376, 313 and 299/core). Combined throughput is total operations divided by summed phase wall times, not the arithmetic mean of individual rates. Latest million-record runs are bulk-only and do not validate CRUD retrieval.

## Capacity planning and sweet spots

| Operating range | Expected bulk create + index productivity |
| --- | --- |
| 50k–100k records/core | Approximately 3,400–3,550/core without physical I/O; 2,000/core local |
| 100k–200k records/core | Approximately 3,000–3,400/core without physical I/O; 1,850–2,130/core local |
| 200k–400k records/core | Approximately 2,700–3,000/core without physical I/O; 1,600–2,000/core local |
| 500k records/core | Best no-op approximately 2,600/core effective; later local approximately 618/core effective under severe pressure |

A practical initial planning target is **3,000 bulk records/s/core without physical I/O** and **1,800 bulk records/s/core with local persistence** before prolonged recovery. These are burst/index-ready planning figures, not guaranteed durable sustained rates.

| Logical CPUs | Engine planning rate | Local index-ready planning rate |
| ---: | ---: | ---: |
| 2 | 6,000/s | 3,600/s |
| 4 | 12,000/s | 7,200/s |
| 8 | 24,000/s | 14,400/s |

The eight-core engine figure is an extrapolation. Local planning rates require sufficient shared storage capacity or acceptable bounded backlog. Sustainable admission must also account for actual physical operations per record and measured persistence service rate.

Provisional configuration: harvest at 75%, initiate horizontal scaling at 75%, reject new DB work at 80%, resume at 75%. Prefer sufficient headroom and evaluate swap separately for dedicated nodes. Use memory, pending persistence, queue age and recovery telemetry together rather than record count alone. The observed density sweet spot is not a hard dataset limit; document shape, index cardinality, working set, memory and storage change the result.

## Next validation and optimization

1. Measure durable sustained ingestion and queue drain separately from index readiness; capture block-device IOPS, throughput, latency and fsync behavior.
2. Measure CPU, GC, swap activity, harvest duration and actual memory reclamation during pressure episodes.
3. Record capacity reopening and successful requester resumption separately to quantify avoidable retry delay.
4. Repeat threshold and retry comparisons with identical software revision, swap configuration, startup memory and workload.
5. Evaluate batched temporary persistence (head log) followed by individual leaf-file materialization as a potential reduction in write overhead; verify crash recovery, read visibility and durability before adopting it.
6. Restore complete operation-level coverage: create with and without supplied UUID, create + index, UUID read, indexed read, update and delete, including reads after harvesting.

## Benchmark provenance and limitations

Historical source: supplied worker-organization-affinity JSON reports dated 2026-11-28. Selected source identifiers (filename timestamp suffix): `010005` (8-core local), `034623` and `041101` (4-core local), `042844` (4-core no-op), `183315`, `184623`, `185503` (2-core no-op CRUD), `182610`, `184252` (2-core local CRUD), `211224`, `223657` (later no-op), `212720`, `231120`, `232238`, `233441`, `233915` (later local), `233610`, `233801` (disabled persistence). Million-record comparisons use the subsequent supplied Markdown benchmark reports, identified by configuration and run order above.

Earlier unsuccessful tests are not silently treated as completed workloads: an 800k local run failed and an initial million-record run was incomplete under earlier watchdog behavior. Later runs demonstrate successful completion with revised recovery handling. These results span multiple development revisions and are not a controlled hardware certification. No-op results do not establish durable storage correctness; local index-ready results do not establish full persistence drain or fsync durability. No benchmark here establishes unlimited dataset capacity.

## Conclusion

CoCreateDB's bulk indexing engine demonstrates strong per-core productivity and near-linear observed two-to-four-core scaling. Local persistence adds a predictable throughput cost at moderate density and a much larger recovery cost under extreme pressure. The architecture benefits from separating ingestion, persistence, harvesting and admission control, while scaling nodes before resource pressure becomes prolonged.

The objective is not maximum memory occupancy or maximum instantaneous ingestion. It is productive, recoverable and sustainable operation across the complete database lifecycle.
