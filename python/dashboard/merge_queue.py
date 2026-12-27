"""FIFO merge queue: one lazily started daemon worker runs merge jobs one at a time.

Each job runs while holding the same apply-task.lock that apply-task.sh flocks, so a merge
can never interleave with an apply's fetch/reset/branch sequence. A busy lock does not
reject the job: the job is recorded as waiting-for-apply and the worker blocks on the lock.
Status records are kept in memory, keyed by merge_id."""

import fcntl
import os
import queue
import threading
import time
import uuid
from typing import Callable

from app_source_plugin_helpers import _release_apply_lock, _wait_for_apply_lock

_jobs = queue.Queue()
_status = {}
_status_lock = threading.Lock()
_worker_started = False
_start_lock = threading.Lock()


def _lock_dir():
    # Same rule as app_source_plugin_helpers._acquire_apply_lock: read at call time,
    # an empty AGENT_MANAGER_LOCK_DIR counts as unset, default matches apply-task.sh.
    override = os.environ.get("AGENT_MANAGER_LOCK_DIR", "")
    if override:
        return override
    return os.path.join(os.path.expanduser("~"), ".local", "state", "agent-manager", "locks")


def _update(merge_id, drop=(), **fields):
    with _status_lock:
        record = _status[merge_id]
        for key in drop:
            record.pop(key, None)
        record.update(fields)


def _run_one(merge_id, run_merge):
    fd = None
    try:
        lock_dir = _lock_dir()
        os.makedirs(lock_dir, exist_ok=True)
        path = os.path.join(lock_dir, "apply-task.lock")
        probe = open(path, "w")
        try:
            fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fd = probe
        except BlockingIOError:
            # Close the probe first: a second open file on the same lock would block on it.
            probe.close()
            _update(merge_id, status="waiting-for-apply", waiting_since=time.time())
            fd = _wait_for_apply_lock(lock_dir)
        _update(merge_id, drop=("waiting_since",), status="running")
        result = run_merge()
        _update(merge_id, status="done", result=result)
    except Exception as e:
        _update(merge_id, drop=("waiting_since",), status="failed", error=str(e))
    finally:
        if fd is not None:
            _release_apply_lock(fd)


def _worker():
    while True:
        merge_id, run_merge = _jobs.get()
        try:
            _run_one(merge_id, run_merge)
        except Exception as e:
            _update(merge_id, drop=("waiting_since",), status="failed", error=str(e))
        finally:
            _jobs.task_done()


def _ensure_worker():
    global _worker_started
    with _start_lock:
        if not _worker_started:
            threading.Thread(target=_worker, daemon=True, name="merge-queue").start()
            _worker_started = True


def enqueue(run_merge: Callable[[], dict]) -> str:
    merge_id = uuid.uuid4().hex
    with _status_lock:
        _status[merge_id] = {"status": "queued"}
    _jobs.put((merge_id, run_merge))
    _ensure_worker()
    return merge_id


def get_status(merge_id):
    with _status_lock:
        record = _status.get(merge_id)
        return dict(record) if record is not None else None
