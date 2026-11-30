# NFS CRUD request/response run (stopped)

Status: stopped after approximately 17.5 minutes. Target workload was 100,000 records across two standalone DB instances, with one create, read, update, and delete request per record. Persistence was configured through the local Disk adapter at the NFS mount.

Neither instance emitted its first progress marker (50,000 creates). The run therefore did not reach the end-of-CRUD queue snapshot. The runner did not persist rolling latency samples, so acknowledged counts, request/response timings, and queue depths are unavailable. This is an incomplete attempt, not a valid throughput result.

The benchmark stopped before CRUD completion; it does not establish that the remaining work was only indexing or NFS persistence draining.
