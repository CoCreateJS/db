# Worker-affinity result matrix

These are navigation links to selected raw runs. Original run folders remain at the `results/worker-affinity-...` paths so existing references and every historical artifact remain available. The linked result's `report.md`, `result.json`, and `run-context.json` are the source of truth.

The folder structure is:

```text
worker-affinity/
├── 2-workers/{local-disk,no-physical-io}/<records>/
├── 4-workers/{local-disk,no-physical-io}/<records>/
└── 8-workers/{local-disk,persistence-disabled}/<records>/
```

`no-physical-io` links to runs using a no-op adapter (unless explicitly labeled `disabled`). `persistence-disabled` has no local persistence tier. These represent different execution paths.

## Two workers · 2-vCPU, 7.7-GiB host

| Total records | Local disk | No physical I/O |
| ---: | --- | --- |
| 50K | Not available | Not available |
| 100K | [24.93 s](2-workers/local-disk/100k/) | [14.11 s](2-workers/no-physical-io/100k/) — persistence disabled |
| 200K | [49.91 s](2-workers/local-disk/200k/) | [29.37 s](2-workers/no-physical-io/200k/) — persistence disabled |
| 400K | [107.58 s](2-workers/local-disk/400k/) | [66.48 s](2-workers/no-physical-io/400k/) — includes 10K CRUD/org |
| 600K | [166.81 s](2-workers/local-disk/600k/) | [104.31 s](2-workers/no-physical-io/600k/) |
| 800K | [247.58 s](2-workers/local-disk/800k/) | [148.59 s](2-workers/no-physical-io/800k/) |
| 1M | [809.06 s](2-workers/local-disk/1m/) — passed; later partial reached index-ready in 654.21 s | [217.37 s](2-workers/no-physical-io/1m/) |

The latest 1M local run that reached index-ready but failed during additional CRUD sampling is preserved [here](../worker-affinity-1000000-2x-2026-11-29T14-54-54.389Z/). It is not the passed baseline.

## Four workers · 4-vCPU, 15.5-GiB host

| Total records | Local disk | No physical I/O |
| ---: | --- | --- |
| 50K–200K | Not available | Not available |
| 400K | [46.95 s](4-workers/local-disk/400k/) — includes 10K CRUD/org | Not available |
| 600K | Not available | Not available |
| 800K | [98.36 s](4-workers/local-disk/800k/) — includes 10K CRUD/org | [66.96 s](4-workers/no-physical-io/800k/) |
| 1M | Not available | Not available |

## Eight workers · 8-vCPU, 31.1-GiB host

| Total records | Local disk | Persistence disabled |
| ---: | --- | --- |
| 50K–200K | Not available | Not available |
| 400K | [25.29 s](8-workers/local-disk/400k/) — includes 10K CRUD/org | Not available |
| 600K–800K | Not available | Not available |
| 1M | [60.23 s](8-workers/local-disk/1m/) — includes 10K CRUD/org | [37.34 s](8-workers/persistence-disabled/1m/) — includes 10K CRUD/org |

## What to compare

Elapsed time is create plus index-ready time; throughput is total records divided by that elapsed time. Persistence is not awaited. Each linked run has the detailed host/worker CPU and memory samples, queue depths, operation statistics, correctness checks, and fixture context available for its schema/version. Use the cross-run interpretation and caveats in [`../../benchmark-findings.md`](../../benchmark-findings.md).

The matrix is intentionally sparse where a machine-size / record-count / persistence-mode combination was never run. Missing cells are not zero and have not been interpolated.
