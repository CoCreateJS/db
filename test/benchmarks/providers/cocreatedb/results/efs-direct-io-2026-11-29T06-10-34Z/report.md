# Direct EFS write benchmark

Mount: `/mnt/efs/db` (NFSv4.1). Each test used two child processes and organization-style leaf/branch directories. Each successful operation wrote one 1 KiB temporary file and renamed it to its final name. Each case ran for 60 seconds.

| Case | libuv pool per process | concurrent write lanes per process | Files written | File writes/s | write+rename API calls/s | MiB/s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| pool4-concurrency4 | 4 | 4 | 22045 | 367.4 | 734.8 | 0.359 |
| pool4-concurrency16-current | 4 | 16 | 21403 | 356.7 | 713.4 | 0.348 |
| pool16-concurrency16 | 16 | 16 | 23001 | 383.4 | 766.7 | 0.374 |
| pool16-concurrency64 | 16 | 64 | 22211 | 370.2 | 740.4 | 0.362 |

File writes/s counts successful file transactions. API calls/s counts writeFile plus rename. Neither is an exact NFS RPC or EFS CloudWatch IOPS count. No fsync was added, matching the DB adapter. Temporary EFS files were removed after each case. Raw worker timings and errors are in [result.json](./result.json); the reproducible harness is [efs-direct-io.mjs](./efs-direct-io.mjs).
