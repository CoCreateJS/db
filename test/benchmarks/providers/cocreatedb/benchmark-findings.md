# CoCreateDB worker-affinity benchmark findings

**Snapshot date:** 2026-11-29
**Primary workload:** one organization per worker, evenly divided records, local DB in each worker
**Endpoint:** all records acknowledged and index queue drained; persistence is sampled but not awaited

## Summary

The available runs support near-proportional scaling over parts of the tested range, but they do not establish one universal linear curve. Results vary with worker count, storage mode, memory pressure, fixture version, and whether the run performs post-load CRUD. The clearest evidence for an approximately linear band comes from the eight-worker local-disk series between 400K and 1M: elapsed time rises from 25.29 s to 60.23 s as records rise 2.5×, while effective create-and-index throughput is about 15.8K–16.6K records/s.

There is a pronounced one-million-record slowdown in the two-worker local-disk history. Earlier 100K–800K zero-CRUD runs take approximately 24.9, 49.9, 107.6, 166.8, and 247.6 seconds; the only fully passed one-million local-disk run takes 809.1 seconds. That jump is not explained by record count alone and coincides with high host memory use and substantial persistence backlog. A later one-million run reached index-ready in 654.2 seconds but failed during additional CRUD sampling, so it is useful phase evidence, not a passed end-to-end result. The cause is not proven by these benchmarks.

The two-worker runs without physical persistence scale more smoothly through 1M, but their throughput declines as the workload grows. The 100K and 200K points use persistence-disabled mode, while 400K–1M use a no-op adapter; they share the absence of physical I/O but are not identical paths. This is consistent with increasing memory, indexing, and runtime costs; it does not prove that disk is the only cause of the local-disk slowdown. The eight-worker one-million local-disk run completed in 60.23 seconds on an 8-vCPU, 31.1-GiB host, but it also ran 10,000 CRUD operations per organization. Treat it as a capacity observation rather than a direct comparison with the newer CRUD-zero two-worker runs.

## Selected observations

| Host / workers | Total records | Persistence mode | CRUD after load, per org | Create + index | Effective throughput | Peak host memory | Persistence backlog at index-ready |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 2 vCPU / 2 workers | 100K | local disk | 0 | 24.93 s | 4.05K/s | 35.8% | 150,532 |
| 2 vCPU / 2 workers | 200K | local disk | 0 | 49.91 s | 4.01K/s | 48.2% | 301,194 |
| 2 vCPU / 2 workers | 400K | local disk | 0 | 107.58 s | 3.72K/s | 67.6% | 600,414 |
| 2 vCPU / 2 workers | 600K | local disk | 0 | 166.81 s | 3.60K/s | 89.0% | 902,814 |
| 2 vCPU / 2 workers | 800K | local disk | 0 | 247.58 s | 3.23K/s | 90.4% | 1,167,052 |
| 2 vCPU / 2 workers | 1M | local disk | 0 | 809.06 s | 1.24K/s | 90.3% | 153,957 |
| 2 vCPU / 2 workers | 100K | disabled | 0 | 14.11 s | 7.09K/s | 32.7% | 0 |
| 2 vCPU / 2 workers | 200K | disabled | 0 | 29.37 s | 6.81K/s | 39.3% | 0 |
| 2 vCPU / 2 workers | 400K | no-op adapter | 10,000 | 66.48 s | 6.02K/s | 57.2% | 0 |
| 2 vCPU / 2 workers | 600K | no-op adapter | 0 | 104.31 s | 5.75K/s | 64.2% | 0 |
| 2 vCPU / 2 workers | 800K | no-op adapter | 0 | 148.59 s | 5.38K/s | 82.3% | 0 |
| 2 vCPU / 2 workers | 1M | no-op adapter | 0 | 217.37 s | 4.60K/s | 88.5% | 0 |
| 4 vCPU / 4 workers | 400K | local disk | 10,000 | 46.95 s | 8.52K/s | 87.6% | 595,412 |
| 4 vCPU / 4 workers | 800K | local disk | 10,000 | 98.36 s | 8.13K/s | 91.9% | 1,176,623 |
| 4 vCPU / 4 workers | 800K | no-op adapter | 0 | 66.96 s | 11.95K/s | 44.0% | 0 |
| 8 vCPU / 8 workers | 400K | local disk | 10,000 | 25.29 s | 15.82K/s | 56.9% | 582,277 |
| 8 vCPU / 8 workers | 1M | local disk | 10,000 | 60.23 s | 16.62K/s | 79.3% | 1,520,878 |
| 8 vCPU / 8 workers | 1M | persistence disabled | 10,000 | 37.34 s | 26.78K/s | not sampled in this schema | 0 |

All values are from single runs. Values are rounded from each run's raw JSON. The machine-memory column is host-wide sampled usage when available. Worker RSS is a different measurement and should not be added to host memory.

## What the measurements suggest

### Scaling and the one-million dip

For two workers with local disk and zero post-load CRUD, the 100K–800K progression is broadly proportional in elapsed time, though throughput declines from roughly 4.05K/s to 3.23K/s. At 1M, the passed run is a large outlier at 809 seconds and 1.24K/s. The later partial run's index-ready endpoint at 654 seconds still shows a severe slowdown. This is a meaningful regression signal, but the dataset is not a controlled repeated experiment: the 1M attempts had changing memory admission, heap, persistence, and checkpoint behavior. Do not attribute the dip to a single component yet.

The two-worker runs without physical persistence (100K–1M; the 400K run includes CRUD) take 14.1, 29.4, 66.5, 104.3, 148.6, and 217.4 seconds. Excluding the CRUD-bearing 400K result, the shape is comparatively smooth. This indicates that larger working sets themselves add cost even without physical persistence. A same-version, repeated 1M local/no-op comparison with identical fixture and heap policy is still needed to isolate the storage contribution.

### Memory and storage queue

At 600K–1M on the two-vCPU host, sampled host memory reaches about 89–90% in several runs. The local persistence queue grows to roughly 0.9–1.2M pending items at index-ready for the selected 600K–800K runs. The selected 1M pass reports a lower 154K queue, but takes much longer; a smaller endpoint backlog does not mean the run was faster or that physical writes were completed sooner. Queue items are adapter work, not unique files or device IOPS.

The eight-worker 1M local run has a 1.52M persistence backlog at index-ready while indexing finishes in about 60 seconds. This demonstrates the intended separation: index-ready does not wait for storage drain. It also means persistence throughput and backlog need their own comparisons.

### Practical capacity range (“sweet spot”)

For a node with eight workers and about 31 GiB RAM, the 400K–1M observations are the strongest currently available operating band: 50K–125K records per worker, about 15.8K–16.6K aggregate create-and-index records/s, and under 80% sampled host memory in these runs. That is a provisional tested range, not a production sizing guarantee or cost optimum. The 1M run left substantial persistence work queued, so it is an indexing-capacity result rather than a fully durable completion time.

On the 2-vCPU / 7.7-GiB host, 400K is a much more comfortable observed local-disk point (about 67.6% peak host memory); 600K and above approach the observed memory ceiling. The 1M dip makes this host unsuitable for a confident 1M local-disk capacity claim until the slowdown and latest runtime changes are isolated.

## Coverage and comparability gaps

- There is no complete 50K-to-1M matrix for every machine size. Two-worker local/no-op coverage is broad; four-worker coverage starts at 400K and is sparse; eight-worker coverage has 400K and 1M local-disk points, plus 1M with persistence disabled.
- `disabled` removes the local persistence tier; `no-op` preserves the adapter call path but performs no physical persistence I/O. They are labeled separately.
- Some older runs perform 10,000 CRUD operations per organization after indexing; newer two-worker scale runs usually specify zero. Keep CRUD-bearing results out of strict create/index-only comparisons.
- The benchmark fixture, runtime, memory policy, and instrumentation changed during these runs. The latest failed/stopped runs are retained but are not promoted as passed throughput baselines.
- These are single-host, single-run measurements. Run at least three matched trials per matrix cell, with fixed source revision, fixture, CRUD count, memory/heap settings, and disk mode before making tuning decisions.

## Artifacts

Use the [organized worker-affinity matrix](results/worker-affinity/README.md) for selected runs. The linked folders remain under `results/worker-affinity-*`; result JSON, run context, and reports are retained. Large phase snapshots remain for failed, stopped, or incomplete runs and are omitted from passed runs. See the [full result catalog](results/README.md) for the other benchmark families and historical scenarios.
