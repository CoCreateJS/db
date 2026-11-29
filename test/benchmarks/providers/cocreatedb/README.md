# CoCreateDB benchmarks

This directory holds CoCreateDB benchmark runs and their interpretation. The benchmark families measure different runtime shapes; compare results only within a family and with matching workload settings.

## Findings and navigation

- [Benchmark findings](benchmark-findings.md) summarizes the worker-affinity scaling results, memory behavior, the observed one-million-record slowdown, and current limits on conclusions.
- [Worker-affinity result matrix](results/worker-affinity/README.md) organizes the selected two-, four-, and eight-worker runs by persistence mode and total records. Each entry links to the original immutable run folder, which contains raw JSON, report, and run context where available.
- [Full result catalog](results/README.md) documents the retained benchmark families, historic workloads, partial runs, and diagnostic reports.

## Benchmark families

| Family | What it measures | Where to start |
| --- | --- | --- |
| Standard provider lane | Shared provider fixture and CRUD/query comparison | [`test/benchmarks/standard.mjs`](../../standard.mjs) |
| Worker affinity | One DB process and one pinned organization per worker; index-ready and persistence measured separately | [Worker-affinity matrix](results/worker-affinity/README.md) |
| Organization and tree diagnostics | Alternate organization, array, and primary-tree topologies | [Full result catalog](results/README.md) |
| Capacity and lifecycle diagnostics | CRUD acknowledgements, queues, memory, CPU, and checkpoint snapshots | [`test/benchmarks/diagnostics/`](../../diagnostics/) |
| Storage experiments | Local disk, coalescing, EBS/EFS, and direct object-storage experiments | [Full result catalog](results/README.md) |

Worker-affinity is the relevant lane for node sizing by worker count. Each worker owns one organization and executes its own local DB; this differs from a single DB with several organizations or primary trees. The `workers` and host CPU counts are recorded separately in every run.

## Reading the results

`createAndIndexMs` ends when all records are acknowledged and the index queue is empty. It does not wait for persistence to drain. Local disk runs report the remaining persistence backlog at index-ready; that queue count is not a count of unique files or physical device IOPS. No-op and disabled modes are distinct and are not interchangeable with durable storage.

The selected result links do not delete or rewrite historical raw data. Failed, stopped, and partial attempts remain in their original folders and are listed in the matrix/report when they materially change interpretation. No test is run by generating these documents.

## Standard provider baseline

The canonical same-fixture in-process benchmark is [`test/benchmarks/standard.mjs`](../../standard.mjs), using [`test/fixtures/lifecycle.mjs`](../../../fixtures/lifecycle.mjs). It writes raw runs, manifests, and reports under `results/`. The current selected baselines are listed in [`results/README.md`](results/README.md).

Run from the DB module root with `npm run benchmark:standard`. See [`test/benchmarks/README.md`](../../README.md) for the measurement contract, supported settings, and report format. CoCreateDB diagnostics are separate from provider-comparison history.
