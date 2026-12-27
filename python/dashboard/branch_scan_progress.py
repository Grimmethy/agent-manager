"""In-memory progress of one branch scan per repo root (step 1 of 5 of the branch-scan progress chain).

Each build thread calls begin(root) and gets its own record, bound to that thread. step, total,
branch_done and end update only the calling thread's record, so an older overlapping build cannot
touch a newer one. snapshot(root) returns the highest-sequence active record (else the newest
finished one); end(root, error) replaces last(root) only when its sequence is higher than the
current last record's. note_memo(hit) keeps a thread-local reused/fresh tally that begin resets and
end reads and clears. Every public function catches its own exceptions, logs once and returns None.
"""
import logging
import os
import threading
import time

logger = logging.getLogger(__name__)

_lock = threading.Lock()
_clock = time.time
_seq = 0
_active = {}     # root -> list of active records (each record is a dict with a "seq" key)
_last = {}       # root -> finished record (only the documented keys)
_last_seq = {}   # root -> sequence number of _last[root]
_local = threading.local()  # .bound: root -> this thread's record; .reused / .fresh: memo tally

_SNAPSHOT_KEYS = ("step", "done", "total", "startedAt", "lastBranchAt",
                  "slowestBranch", "slowestSeconds", "reused", "fresh")
_LAST_KEYS = ("seconds", "result", "error", "done", "total", "step",
              "slowestBranch", "slowestSeconds", "reused", "fresh")


def _tls_bound():
    if not hasattr(_local, "bound"):
        _local.bound = {}
        _local.reused = 0
        _local.fresh = 0
    return _local.bound


def _my_record(root):
    return _tls_bound().get(root)


def _fail(name, root=None):
    logger.warning("branch scan progress %s failed for %s", name, root, exc_info=True)


def set_clock(fn):
    global _clock
    try:
        with _lock:
            _clock = fn
    except Exception:
        _fail("set_clock")
    return None


def begin(root):
    global _seq
    try:
        with _lock:
            clock = _clock
        now = clock()
        with _lock:
            _seq += 1
            rec = {"seq": _seq, "root": root, "step": None, "done": 0, "total": None,
                   "startedAt": now, "lastBranchAt": None, "slowestBranch": None,
                   "slowestSeconds": None, "reused": 0, "fresh": 0}
            _active.setdefault(root, []).append(rec)
        bound = _tls_bound()
        bound[root] = rec
        _local.reused = 0
        _local.fresh = 0
    except Exception:
        _fail("begin", root)
    return None


def step(root, name):
    try:
        rec = _my_record(root)
        if rec is None:
            return None
        with _lock:
            rec["step"] = name
    except Exception:
        _fail("step", root)
    return None


def total(root, n):
    try:
        rec = _my_record(root)
        if rec is None:
            return None
        with _lock:
            rec["total"] = n
    except Exception:
        _fail("total", root)
    return None


def branch_done(root, branch, seconds):
    try:
        rec = _my_record(root)
        if rec is None:
            return None
        with _lock:
            clock = _clock
        now = clock()
        with _lock:
            rec["done"] = (rec["done"] or 0) + 1
            rec["lastBranchAt"] = now
            if rec["slowestSeconds"] is None or seconds > rec["slowestSeconds"]:
                rec["slowestBranch"] = branch
                rec["slowestSeconds"] = seconds
    except Exception:
        _fail("branch_done", root)
    return None


def note_memo(hit):
    try:
        _tls_bound()
        if hit:
            _local.reused += 1
        else:
            _local.fresh += 1
        rec = _my_record_any_root()
        if rec is not None:
            with _lock:
                key = "reused" if hit else "fresh"
                rec[key] += 1
    except Exception:
        _fail("note_memo")
    return None


def _my_record_any_root():
    # The memo tally is per thread; the bound record for it is the one begin bound on this thread.
    bound = _tls_bound()
    if not bound:
        return None
    return bound[next(reversed(bound))]


def _project(root):
    return os.path.basename(str(root).rstrip(os.sep)) or str(root)


def end(root, error):
    try:
        bound = _tls_bound()
        rec = bound.pop(root, None)
        if rec is None:
            return None
        with _lock:
            lst = _active.get(root, [])
            lst[:] = [r for r in lst if r is not rec]
            if not lst:
                _active.pop(root, None)
            clock = _clock
        now = clock()
        with _lock:
            reused = _local.reused
            fresh = _local.fresh
            _local.reused = 0
            _local.fresh = 0
            result = "ok" if error is None else "error"
            finished = {"seconds": now - rec["startedAt"], "result": result, "error": error,
                        "done": rec["done"], "total": rec["total"], "step": rec["step"],
                        "slowestBranch": rec["slowestBranch"],
                        "slowestSeconds": rec["slowestSeconds"],
                        "reused": reused, "fresh": fresh}
            if root not in _last_seq or rec["seq"] > _last_seq[root]:
                _last[root] = dict(finished)
                _last_seq[root] = rec["seq"]
        slowest = ("%s (%ss)" % (finished["slowestBranch"], finished["slowestSeconds"])
                   if finished["slowestSeconds"] is not None else "none")
        logger.info("branch scan %s: %s in %.2fs, %s of %s branches, slowest %s, reused %s, fresh %s",
                    _project(root), result, finished["seconds"],
                    finished["done"], "?" if finished["total"] is None else finished["total"],
                    slowest, reused, fresh)
    except Exception:
        _fail("end", root)
    return None


def snapshot(root):
    try:
        with _lock:
            lst = _active.get(root)
            if lst:
                rec = max(lst, key=lambda r: r["seq"])
                return {k: rec[k] for k in _SNAPSHOT_KEYS}
            if root in _last:
                last_rec = _last[root]
                return {k: last_rec.get(k) for k in _SNAPSHOT_KEYS}
            return {k: None for k in _SNAPSHOT_KEYS}
    except Exception:
        _fail("snapshot", root)
    return None


def last(root):
    try:
        with _lock:
            rec = _last.get(root)
            return dict(rec) if rec is not None else None
    except Exception:
        _fail("last", root)
    return None
