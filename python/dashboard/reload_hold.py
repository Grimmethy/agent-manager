"""Reload-hold gate: defer a reloader trigger while requests are in flight.

State is in memory only. Only hold(), release() and request_reload() touch
the counter and the pending trigger.
"""
import contextlib
import logging
import threading
import time

log = logging.getLogger(__name__)

_lock = threading.Lock()
_count = 0
_pending = None  # None, or dict with keys: trigger, filename, time


@contextlib.contextmanager
def hold():
    """Mark one request as in flight for the duration of the with-block."""
    global _count
    with _lock:
        _count += 1
        n = _count
    log.info("reload_hold: hold started (in-flight=%d)", n)
    try:
        yield
    finally:
        release()


def release():
    """End one hold. When the count reaches 0, run the pending trigger once."""
    global _count, _pending
    record = None
    with _lock:
        if _count > 0:
            _count -= 1
        n = _count
        if _count == 0 and _pending is not None:
            record = _pending
            _pending = None
    log.info("reload_hold: hold released (in-flight=%d)", n)
    if record is not None:
        log.info("reload_hold: running deferred reload for %s", record["filename"])
        try:
            record["trigger"]()
        except Exception:
            log.exception("reload_hold: deferred reload for %s failed", record["filename"])
            raise


def request_reload(original_trigger, filename):
    """Run original_trigger now if nothing is held, else defer it.

    Returns True if the trigger ran now, False if it was deferred. A newer
    deferred request replaces an older pending one, so the trigger runs once.
    """
    global _pending
    with _lock:
        if _count > 0:
            _pending = {"trigger": original_trigger, "filename": filename, "time": time.time()}
            log.info("reload_hold: reload deferred for %s (in-flight=%d)", filename, _count)
            return False
        original_trigger()
        return True
