#!/usr/bin/env python3
"""release-model-cache.py -- drop the page-cache copy of the llama-server model file.

Finds the llama-server process in /proc, reads the value after its --model flag, and asks the kernel to drop
the cached pages of that file (posix_fadvise POSIX_FADV_DONTNEED). Read-only on the model file: it never
writes, never needs root, and never talks to the model server. Always exits 0; the launch script treats any
failure as a logged warning and goes on.

  python3 scripts/release-model-cache.py
"""
import os
import sys


def find_model_path(processes):
    """Return the value after --model for the llama-server argv list, or None."""
    for argv in processes:
        argv = list(argv)
        if not argv or os.path.basename(argv[0]) != 'llama-server':
            continue
        if '--model' in argv:
            i = argv.index('--model')
            if i + 1 < len(argv):
                return argv[i + 1]
        return None
    return None


def release(path):
    """Ask the kernel to drop the cached pages of path. Opens read-only; never writes."""
    fd = os.open(path, os.O_RDONLY)
    try:
        os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED)
    finally:
        os.close(fd)


def read_processes():
    """argv lists for every process currently visible in /proc (processes that vanish mid-scan are skipped)."""
    procs = []
    for pid in os.listdir('/proc'):
        if not pid.isdigit():
            continue
        try:
            with open(os.path.join('/proc', pid, 'cmdline'), 'rb') as f:
                raw = f.read()
        except OSError:
            continue
        args = [x.decode('utf8', 'replace') for x in raw.split(b'\0') if x]
        if args:
            procs.append(args)
    return procs


def read_mem_available():
    """MemAvailable in kB from /proc/meminfo. Raises OSError when the line is missing."""
    with open('/proc/meminfo') as f:
        for line in f:
            if line.startswith('MemAvailable:'):
                return int(line.split()[1])
    raise OSError('MemAvailable not found in /proc/meminfo')


def main(processes=None, release_fn=None, meminfo_fn=None):
    if release_fn is None:
        release_fn = release
    if meminfo_fn is None:
        meminfo_fn = read_mem_available
    try:
        if processes is None:
            processes = read_processes()
        path = find_model_path(processes)
        if path is None:
            print('[release-model-cache] no llama-server process running; nothing to release')
            return 0
        before = meminfo_fn()
        release_fn(path)
        after = meminfo_fn()
    except OSError as e:
        print('[release-model-cache] could not release the model file cache: %s' % (e.strerror or e))
        return 0
    print('[release-model-cache] released the model file cache; MemAvailable %s kB before, %s kB after' % (before, after))
    return 0


if __name__ == '__main__':
    sys.exit(main())
