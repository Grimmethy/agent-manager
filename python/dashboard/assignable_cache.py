"""Shared result for GET /api/instances/<lane>/assignable-tasks (task adhoc-the-workers-tab-fetches-the-assignable-task-list-...-1796124166626).

Before: every call ran a full queue scan (node src/next-claimable-task.js --list-assignable) and then a hub lookup for each of
~1000-1500 items inside the serving process, once per lane, for every lane on every Workers-tab poll. Measured 2026-12-08: one
call 1.5-1.8 s alone, the poll burst (one call per lane, in parallel) ~15.8 s, so each lane's picker said "couldn't load tasks".

Now: the scan result is kept per (queue dir, lane) and reused while the queue has not changed; the hub lookup is kept per
(queue dir, task id) and shared by every lane. "Changed" is decided by the queue's own change signature (queue_signature below:
the mtimes of every queue folder and record, plus the env file that holds the tier overrides), never by a timer. The per-lane
tier filter stays in next-claimable-task.js; nothing here re-derives it.
"""
import os
import threading

_lock = threading.Lock()
_scan_cache = {}   # (qdir, lane) -> (signature, items without hub)
_hub_cache = {}    # qdir -> (signature, {task id: hub info or None})


def queue_signature(qdir, extra_paths=()):
    """A value that changes whenever a record is added, removed, moved or rewritten anywhere under qdir (one level of
    sub-folders, e.g. drafting/<lane>/), or when one of extra_paths changes. Reads only directory entries and stat data."""
    parts = []

    def walk(d, depth):
        try:
            st = os.stat(d)
        except OSError:
            return
        parts.append((str(d), st.st_mtime_ns))
        try:
            with os.scandir(d) as it:
                for e in it:
                    try:
                        if e.is_dir(follow_symlinks=False):
                            if depth < 2 and e.name != "worklogs":
                                walk(e.path, depth + 1)
                        elif e.name.endswith(".json"):
                            s = e.stat(follow_symlinks=False)
                            parts.append((e.path, s.st_mtime_ns, s.st_size))
                    except OSError:
                        continue
        except OSError:
            return

    walk(str(qdir), 0)
    for p in extra_paths:
        try:
            s = os.stat(p)
            parts.append((str(p), s.st_mtime_ns, s.st_size))
        except OSError:
            parts.append((str(p), None))
    return hash(tuple(sorted(parts)))


def assignable_items(qdir, lane, signature, scan, hub_lookup):
    """The lane's assignable items with their "hub" field. scan(qdir, lane) -> list of item dicts (the Node scan);
    hub_lookup(task_id) -> hub info or None. A scan runs once per (qdir, lane) per signature; a hub lookup once per
    (qdir, task id) per signature, shared by every lane. Returns new dicts; the cached ones are never handed out."""
    key = (str(qdir), lane)
    with _lock:
        hit = _scan_cache.get(key)
        if hit and hit[0] == signature:
            items = hit[1]
        else:
            items = scan(qdir, lane)
            _scan_cache[key] = (signature, items)
        hubs_entry = _hub_cache.get(str(qdir))
        if not hubs_entry or hubs_entry[0] != signature:
            hubs_entry = (signature, {})
            _hub_cache[str(qdir)] = hubs_entry
        hubs = hubs_entry[1]
        out = []
        for it in items:
            tid = it.get("id")
            if tid not in hubs:
                hubs[tid] = hub_lookup(tid)
            row = dict(it)
            row["hub"] = hubs[tid]
            out.append(row)
    return out


def clear():
    """Tests only: forget every cached result."""
    with _lock:
        _scan_cache.clear()
        _hub_cache.clear()
