'''Top disk I/O offenders, read from /proc once, only when asked.

Called by the Forge start refusal path and nowhere else. Each call does one pass
over /proc: no cache, no background thread, no re-arming timer.
'''

import os

PROC_ROOT = '/proc'


def _read_io_bytes(pid_dir):
    found = 0
    total = 0
    with open(os.path.join(pid_dir, 'io'), encoding='utf-8') as handle:
        for line in handle:
            key, sep, value = line.partition(':')
            if not sep:
                continue
            key = key.strip()
            if key in ('read_bytes', 'write_bytes'):
                total += int(value.strip())
                found += 1
    if found != 2:
        raise ValueError('io file missing read_bytes or write_bytes')
    return total


def _read_name(pid_dir):
    with open(os.path.join(pid_dir, 'comm'), encoding='utf-8') as handle:
        return handle.read().strip()


def top_io_offenders(n=3):
    '''Return up to n dicts of {pid, name, io_bytes}, highest I/O first.

    Returns an empty list when /proc cannot be listed. Pids whose io or comm
    file cannot be read or parsed are skipped.
    '''
    try:
        entries = os.listdir(PROC_ROOT)
    except OSError:
        return []
    rows = []
    for entry in entries:
        if not entry.isdigit():
            continue
        pid_dir = os.path.join(PROC_ROOT, entry)
        try:
            io_bytes = _read_io_bytes(pid_dir)
            name = _read_name(pid_dir)
        except (OSError, ValueError):
            continue
        rows.append({'pid': int(entry), 'name': name, 'io_bytes': io_bytes})
    rows.sort(key=lambda row: row['io_bytes'], reverse=True)
    return rows[:max(0, int(n))]
