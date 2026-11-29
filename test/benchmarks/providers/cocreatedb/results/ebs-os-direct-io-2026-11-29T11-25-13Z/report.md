# Direct OS write benchmark on EBS-backed ext4

Two Python worker processes exercised the local EBS-backed ext4 filesystem for 60 seconds per case. Each transaction wrote a 1 KiB temporary file using `os.open`/`os.write`, closed it, and published it using `os.replace`. Temporary files were removed after each case.

| Python threads per process | File writes/sec | Write + rename calls/sec | MiB/sec |
| ---: | ---: | ---: | ---: |
| 16 | 6452.7 | 12905.4 | 6.301 |
| 64 | 5651.2 | 11302.5 | 5.519 |

The comparison rate counts one write and one rename per completed file. It is not an exact EBS block IOPS count. No fsync was added, matching the DB adapter. See [raw results](./result.json) and the [reproducible harness](./ebs-os-bench.py).
