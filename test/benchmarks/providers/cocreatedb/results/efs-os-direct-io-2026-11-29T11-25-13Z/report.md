# Direct EFS OS syscall benchmark

Two Python worker processes exercised `/mnt/efs/db` for 60 seconds per case. Each transaction wrote a 1 KiB temporary file using `os.open`/`os.write`, closed it, and published it using `os.replace`. Temporary files were removed after each case.

| Python threads per process | File writes/sec | Write + rename calls/sec | MiB/sec |
| ---: | ---: | ---: | ---: |
| 16 | 388.2 | 776.3 | 0.379 |
| 64 | 385.1 | 770.2 | 0.376 |

The comparison rate counts one write and one rename per completed file. It is not an exact NFS RPC or EFS CloudWatch IOPS count. No fsync was added, matching the DB adapter. See [raw results](./result.json) and the [reproducible harness](./efs-os-bench.py).
