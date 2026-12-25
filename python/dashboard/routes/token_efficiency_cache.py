"""Background cache for the token-efficiency report (GET /api/token-efficiency).

Before: a stale report was recomputed inside the request, so the first call after the queue or the stats database changed
blocked for about 21 s.

Now: a request that finds the stored report stale asks start_refresh() for a refresh and serves the previous report at once.
The refresh runs on one daemon thread per days value, and the next request sees the new report. "Stale" is decided by
queue_signature(): a tuple of st_mtime_ns values for the stats database and every queue record, read with stat() only.
Nothing here runs on a timer or polls; the caller's request is the trigger.

This module does not import token_efficiency. The caller passes compute, a zero-argument callable that builds the report.
The paths and env vars match src/token-efficiency.js (dbPathFrom / queueDirFrom).
"""
import logging
import os
import threading
import time

_lock = threading.Lock()
_REPORTS = {}    # days -> {"report": ..., "signature": tuple, "computedAt": float}
_IN_FLIGHT = set()  # days values with a refresh thread running

_log = logging.getLogger(__name__)

_REPO_ROOT_FALLBACK = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))


def _repo_root(env):
    return env.get("AGENT_MANAGER_PIPELINE_DIR") or env.get("AGENT_MANAGER_REPO_ROOT") or _REPO_ROOT_FALLBACK


def db_path_from(env):
    return env.get("AGENT_MANAGER_MODEL_STATS_DB_PATH") or os.path.join(_repo_root(env), "model-stats.db")


def queue_dir_from(env):
    return os.path.join(_repo_root(env), "queue")


def _mtime(path):
    try:
        return os.stat(path).st_mtime_ns
    except OSError:
        return 0


def _walk(d, depth, out):
    out.append(_mtime(d))
    try:
        with os.scandir(d) as it:
            entries = sorted(it, key=lambda e: e.path)
    except OSError:
        return
    for e in entries:
        try:
            if e.is_dir(follow_symlinks=False):
                if depth < 2 and e.name != "worklogs":
                    _walk(e.path, depth + 1, out)
            elif e.name.endswith(".json"):
                out.append(e.stat(follow_symlinks=False).st_mtime_ns)
        except OSError:
            continue


def queue_signature(env=None):
    """Tuple of st_mtime_ns ints: the stats database first, then the queue folder and its records in path order.
    A missing path contributes 0 in its slot. Reads directory entries and stat data only."""
    env = os.environ if env is None else env
    out = [_mtime(db_path_from(env))]
    _walk(queue_dir_from(env), 0, out)
    return tuple(out)


def start_refresh(days, sig, compute):
    """Start one daemon thread that runs compute() for this days value, unless one is already running.
    On success the thread stores {report, signature, computedAt}. If compute() raises, the error is logged, the previous
    entry stays in place, and a later call starts a new thread. Returns True when a thread was started."""
    with _lock:
        if days in _IN_FLIGHT:
            return False
        _IN_FLIGHT.add(days)

    def run():
        ok = False
        report = None
        try:
            report = compute()
            ok = True
        except Exception:
            _log.exception("token-efficiency refresh failed for days=%s", days)
        finally:
            with _lock:
                if ok:
                    _REPORTS[days] = {"report": report, "signature": sig, "computedAt": time.time()}
                _IN_FLIGHT.discard(days)

    thread = threading.Thread(target=run, name=f"token-efficiency-refresh-{days}", daemon=True)
    try:
        thread.start()
    except BaseException:
        with _lock:
            _IN_FLIGHT.discard(days)
        raise
    return True


def get_entry(days):
    """The stored {report, signature, computedAt} for days, or None. Returns a copy of the stored dict."""
    with _lock:
        entry = _REPORTS.get(days)
        return dict(entry) if entry is not None else None


def in_flight(days):
    with _lock:
        return days in _IN_FLIGHT


def reset_for_tests():
    """Tests only: forget every stored report and every in-flight marker."""
    with _lock:
        _REPORTS.clear()
        _IN_FLIGHT.clear()
