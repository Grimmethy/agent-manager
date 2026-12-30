"""One index of the coordinator hub records per project queue, rebuilt only when a hub file changed (found 2026-11-07 in the CPU analysis, after the git memo: a refresh of the Branches
list still cost ~9 s of CPU on the core repo because _hub_for_branch globbed the coordinating/done/superseded folders and parsed EVERY hub record, once per branch and three times per
branch (label, listing, verdict enrichment): ~15,000 json.loads per refresh).

The index lists the hub files in a fixed order (coordinating, then done, then done/_superseded; the order Path.glob gave inside each), keeps each parsed record, and maps a branch name and a sub-task id to
the FIRST file that names it. lookup() answers with the earliest file that matches the branch or any of the task ids, which is exactly what scanning the files in order and stopping at the first
match gave. A file is parsed again only when its (modification time, size) changed; the folder scan is one scandir per folder. A file that is unreadable or not JSON is left out (it is looked at again
when it changes). Kill switch: AGENT_MANAGER_HUB_INDEX=false scans the files the old way on every call."""
import contextlib
import fnmatch
import os
import threading
from pathlib import Path

_lock = threading.Lock()
_cache = {}                # str(qdir) -> {"sig": tuple, "files": {path: (key, record)}, "order": [(path, state, record)], "by_branch": {}, "by_piece_branch": {branch: (pos, pieceId)}, "by_task": {}}
_stats = {"builds": 0, "parses": 0, "lookups": 0, "listingsReused": 0}

_FOLDERS = (
    ("coordinating", ("coordinating",), ("*.json",), "coordinating"),
    # (the old scan also listed file-decompose-hub-*.json after this pattern; every such name already matches *-hub-*.json, so it only repeated files)
    ("done", ("done",), ("*-hub-*.json",), "done"),
    ("superseded", ("done", "_superseded"), ("*hub*.json",), "superseded"),
)


def enabled():
    return os.environ.get("AGENT_MANAGER_HUB_INDEX", "").strip().lower() != "false"


def reset():
    with _lock:
        _cache.clear()
        _names.clear()
        _stats.update(builds=0, parses=0, lookups=0, listingsReused=0)


def stats():
    with _lock:
        return dict(_stats, projects=len(_cache))


# Which names in a folder match its patterns is remembered per folder (2026-11-30). A refresh of the Branches list looks a hub up once or twice per branch and every lookup listed the
# folders and matched every name again: on the core repo (352 branches, ~4,650 files in done/) that was 632 scans, 2.9 million pattern matches and 13.5 s of CPU per refresh, in a server whose
# refreshes run one after another (merge and verdict requests then ran past their 10-minute limit). The names are reused while the folder's own modification time is unchanged: adding,
# removing or renaming a file changes it. Every matching file is still stat'ed on every scan, so a hub file rewritten in place is seen at once, exactly as before.
# A folder changed less than _SETTLE_S ago is not remembered: a second change inside the same clock tick would leave the time unchanged. AGENT_MANAGER_HUB_NAME_CACHE=false lists every time.
_SETTLE_S = 2.0
_names = {}                # folder path -> {"mtime": st_mtime_ns, "patterns": tuple, "paths": [path, ...] in scan order}


def _name_cache_enabled():
    return os.environ.get("AGENT_MANAGER_HUB_NAME_CACHE", "").strip().lower() != "false"


def _matching_paths(folder, patterns, now=None):
    """The paths in `folder` matching `patterns`, pattern by pattern, each in directory order; None when the folder cannot be read."""
    import time
    try:
        mtime = os.stat(folder).st_mtime_ns
    except OSError:
        return None
    use = _name_cache_enabled()
    if use:
        with _lock:
            held = _names.get(folder)
        if held and held["mtime"] == mtime and held["patterns"] == patterns:
            with _lock:
                _stats["listingsReused"] = _stats.get("listingsReused", 0) + 1
            return held["paths"]
    try:
        entries = list(os.scandir(folder))
    except OSError:
        return None
    paths = [entry.path for pattern in patterns for entry in entries if fnmatch.fnmatchcase(entry.name, pattern)]
    wall = (now or time.time)()
    if use and wall - mtime / 1e9 >= _SETTLE_S:
        with _lock:
            _names[folder] = {"mtime": mtime, "patterns": patterns, "paths": paths}
    return paths


def scan(qdir):
    """[(path, state, (mtime_ns, size))] for every hub file, in the order the old file scan visited them: folder by folder, and inside a folder pattern by pattern, each pattern in
    directory order (what Path.glob yields). A branch that two hubs both name (a rescued branch carries Task: trailers of several hubs) must keep getting the SAME hub as before."""
    out = []
    for _name, parts, patterns, state in _FOLDERS:
        folder = os.path.join(str(qdir), *parts)
        paths = _matching_paths(folder, patterns)
        if paths is None:
            continue
        for path in paths:
            try:
                st = os.stat(path)
            except OSError:
                continue
            out.append((path, state, (st.st_mtime_ns, st.st_size)))
    return out


_held = threading.local()  # .entries: {str(qdir) -> index entry} while this thread is inside one_listing()


@contextlib.contextmanager
def one_listing():
    """Inside this block the calling thread checks the hub files once per queue and answers every lookup from that one look.

    2026-12-27: a refresh of the Branches list made 1,100 lookups and each stat'ed all ~540 hub files: 597,000 stats, half of the refresh. A hub file changed
    meanwhile is seen by the next refresh. Other threads, and lookups outside the block, look at the files every time as before."""
    if getattr(_held, "entries", None) is not None:
        yield
        return
    _held.entries = {}
    try:
        yield
    finally:
        _held.entries = None


def _build(qdir, listing, read_json, previous):
    old_files = previous["files"] if previous else {}
    files = {}
    order = []
    by_branch = {}
    by_piece_branch = {}
    by_task = {}
    for path, state, key in listing:
        cached = old_files.get(path)
        if cached and cached[0] == key:
            record = cached[1]
        else:
            record = read_json(Path(path))
            with _lock:
                _stats["parses"] += 1
        files[path] = (key, record)
        if not record or not isinstance(record, dict):
            continue
        pos = len(order)
        order.append((path, state, record))
        by_branch.setdefault(record.get("branch"), pos)
        piece_branches = record.get("pieceBranches")
        if isinstance(piece_branches, dict):
            for piece_id, piece_branch in piece_branches.items():
                if not isinstance(piece_branch, str) or not piece_branch:
                    continue
                try:
                    by_piece_branch.setdefault(piece_branch, (pos, piece_id))
                except TypeError:
                    continue
        for sub in record.get("subTasks") or []:
            if isinstance(sub, dict):
                try:
                    by_task.setdefault(sub.get("id"), pos)
                except TypeError:          # an unhashable id could never equal a branch task id
                    continue
    return {"sig": tuple((p, s, k) for p, s, k in listing), "files": files, "order": order, "by_branch": by_branch, "by_piece_branch": by_piece_branch, "by_task": by_task}


def lookup(qdir, branch, task_ids, read_json):
    """(record, state) of the first hub file that owns this branch (its `branch` field, or a piece branch) or holds one of `task_ids` among its subTasks, else None."""
    hit = lookup_with_piece(qdir, branch, task_ids, read_json)
    return (hit[0], hit[1]) if hit else None


def lookup_with_piece(qdir, branch, task_ids, read_json):
    """(record, state, piece_id) of the first hub file matching the branch (own branch or a piece branch) or any task id; piece_id is the piece's id when the winning hit was a piece branch, and None for the hub's own branch or task-only hits."""
    key = str(qdir)
    held = getattr(_held, "entries", None)
    entry = held.get(key) if held is not None else None
    with _lock:
        _stats["lookups"] += 1
    if entry is None:
        listing = scan(qdir)
        sig = tuple((p, s, k) for p, s, k in listing)
        with _lock:
            entry = _cache.get(key)
        if entry is None or entry["sig"] != sig:
            entry = _build(qdir, listing, read_json, entry)
            with _lock:
                _stats["builds"] += 1
                _cache[key] = entry
        if held is not None:
            held[key] = entry
    best = entry["by_branch"].get(branch)
    best_piece = None
    try:
        piece_hit = entry.get("by_piece_branch", {}).get(branch)
    except TypeError:
        piece_hit = None
    # On a tie the hub's own branch wins (piece_id stays None).
    if piece_hit is not None and (best is None or piece_hit[0] < best):
        best, best_piece = piece_hit
    for task_id in task_ids:
        try:
            pos = entry["by_task"].get(task_id)
        except TypeError:
            continue
        if pos is not None and (best is None or pos < best):
            best, best_piece = pos, None
    if best is None:
        return None
    path, state, record = entry["order"][best]
    return record, state, best_piece
