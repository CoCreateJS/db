#!/usr/bin/env python3
"""Run the same direct POSIX write pattern on the local EBS-backed ext4 volume."""
import concurrent.futures
import json
import os
import subprocess
import sys
import time
from pathlib import Path

PAYLOAD = b'a' * 1024
DURATION_SECONDS = 60
OUTPUT_DIR = Path(__file__).parent
MOUNT = OUTPUT_DIR / 'scratch'
RUN_ROOT = MOUNT / '.ebs-os-direct-io-2026-11-29T11-25-13Z'
OUTPUT = OUTPUT_DIR / 'result.json'
CASES = [16, 64]


def worker(root_text, worker_id, lanes, duration):
    root = Path(root_text)
    dirs = [root / f'organization-{worker_id}' / kind for kind in ('leaves', 'branches')]
    deadline = time.monotonic() + duration
    latencies = []
    count = 0

    def run_lane(lane):
        sequence = 0
        samples = []
        completed = 0
        directory = dirs[lane % 2]
        while time.monotonic() < deadline:
            name = f'{os.getpid()}-{lane}-{sequence}.json'
            target = directory / name
            temp = directory / f'{name}.{os.getpid()}.tmp'
            sequence += 1
            started = time.perf_counter()
            fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
            try:
                offset = 0
                while offset < len(PAYLOAD):
                    offset += os.write(fd, PAYLOAD[offset:])
            finally:
                os.close(fd)
            os.replace(temp, target)
            completed += 1
            samples.append((time.perf_counter() - started) * 1000)
        return completed, samples

    started = time.monotonic()
    with concurrent.futures.ThreadPoolExecutor(max_workers=lanes) as pool:
        for completed, samples in pool.map(run_lane, range(lanes)):
            count += completed
            latencies.extend(samples)
    elapsed = time.monotonic() - started
    latencies.sort()
    percentile = lambda p: latencies[min(len(latencies) - 1, int(len(latencies) * p))] if latencies else 0
    return {'workerId': worker_id, 'lanes': lanes, 'completedFiles': count,
            'bytes': count * len(PAYLOAD), 'elapsedSeconds': elapsed,
            'p50WriteRenameMs': percentile(.50), 'p95WriteRenameMs': percentile(.95),
            'maxWriteRenameMs': latencies[-1] if latencies else 0}


def clean(path):
    if not path.exists():
        return
    files = []
    directories = []
    for directory, subdirs, names in os.walk(path, topdown=True):
        directories.extend(Path(directory) / name for name in subdirs)
        files.extend(Path(directory) / name for name in names)
    with concurrent.futures.ThreadPoolExecutor(max_workers=64) as pool:
        list(pool.map(os.unlink, files))
    for directory in sorted(directories, key=lambda p: len(p.parts), reverse=True):
        directory.rmdir()
    path.rmdir()


if len(sys.argv) > 1 and sys.argv[1] == 'worker':
    print(json.dumps(worker(sys.argv[2], int(sys.argv[3]), int(sys.argv[4]), int(sys.argv[5]))))
    raise SystemExit(0)

results = []
for lanes in CASES:
    case_root = RUN_ROOT / f'lanes-{lanes}'
    for worker_id in (1, 2):
        for kind in ('leaves', 'branches'):
            (case_root / f'organization-{worker_id}' / kind).mkdir(parents=True, exist_ok=True)
    started_at = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
    children = [subprocess.Popen([sys.executable, __file__, 'worker', str(case_root),
                                  str(worker_id), str(lanes), str(DURATION_SECONDS)],
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                for worker_id in (1, 2)]
    worker_results = []
    for child in children:
        stdout, stderr = child.communicate()
        if child.returncode:
            raise RuntimeError(f'worker exited {child.returncode}: {stderr}')
        worker_results.append(json.loads(stdout))
    ended_at = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
    total_files = sum(item['completedFiles'] for item in worker_results)
    total_bytes = sum(item['bytes'] for item in worker_results)
    result = {'lanesPerProcess': lanes, 'processCount': 2, 'startedAt': started_at,
              'endedAt': ended_at, 'durationSeconds': DURATION_SECONDS,
              'payloadBytesPerFile': len(PAYLOAD), 'workers': worker_results,
              'totalCompletedFiles': total_files,
              'fileWritesPerSecond': total_files / DURATION_SECONDS,
              'writeAndRenameCallsPerSecond': total_files * 2 / DURATION_SECONDS,
              'payloadMiBPerSecond': total_bytes / DURATION_SECONDS / 1048576}
    results.append(result)
    print(json.dumps({'lanesPerProcess': lanes, 'filesPerSecond': round(result['fileWritesPerSecond'], 1),
                      'writeAndRenameCallsPerSecond': round(result['writeAndRenameCallsPerSecond'], 1),
                      'MiBPerSecond': round(result['payloadMiBPerSecond'], 3)}), flush=True)
    clean(case_root)

report = {'test': 'Direct POSIX-style syscalls from Python os.open/os.write/os.close/os.replace on local EBS-backed ext4',
          'mount': str(MOUNT), 'filesystemSource': '/dev/nvme0n1p1',
          'payloadBytesPerFile': len(PAYLOAD), 'durationSecondsPerCase': DURATION_SECONDS,
          'filesystemCallDefinition': 'One successful file transaction uses open, write, close, and atomic replace; displayed write+rename API rate is for comparison with the Node test, not block-device IOPS.',
          'limitations': ['Local EBS volume IOPS provisioning was not available from the host.',
                          'No fsync, matching the DB adapter.',
                          'The OS syscall count is not the same as EBS block IOPS; filesystem metadata and caching alter the mapping.'],
          'cases': results}
OUTPUT.write_text(json.dumps(report, indent=2))
table = ['| Python threads per process | File writes/sec | Write + rename calls/sec | MiB/sec |',
         '| ---: | ---: | ---: | ---: |']
for item in results:
    table.append(f"| {item['lanesPerProcess']} | {item['fileWritesPerSecond']:.1f} | {item['writeAndRenameCallsPerSecond']:.1f} | {item['payloadMiBPerSecond']:.3f} |")
text = ('# Direct OS write benchmark on EBS-backed ext4\n\n'
        'Two Python worker processes exercised the local EBS-backed ext4 filesystem for 60 seconds per case. Each transaction wrote a 1 KiB temporary file using `os.open`/`os.write`, closed it, and published it using `os.replace`. Temporary files were removed after each case.\n\n'
        + '\n'.join(table) + '\n\n'
        + 'The comparison rate counts one write and one rename per completed file. It is not an exact EBS block IOPS count. No fsync was added, matching the DB adapter. See [raw results](./result.json) and the [reproducible harness](./ebs-os-bench.py).\n')
(OUTPUT_DIR / 'report.md').write_text(text)
clean(RUN_ROOT)
print(f'Saved {OUTPUT}')
