"""Reload-hold gate: make a Werkzeug reload wait while requests are in flight.

State is in memory only. hold()/release() keep one count of requests in
flight under one Condition. install_gate() wraps ReloaderLoop.trigger_reload so
that the reload waits, on the reloader's own thread, until the count is 0.

Written against Werkzeug 3.1.8: ReloaderLoop.trigger_reload(self, filename).
"""
import contextlib
import functools
import logging
import threading

import flask

log = logging.getLogger(__name__)

_lock = threading.Lock()
_cond = threading.Condition(_lock)
_count = 0
_installed = None  # None, or (loop_class, original_method) once the gate is in place


def _take():
    """Add one hold to the count."""
    global _count
    with _cond:
        _count += 1
        n = _count
    log.info("reload_hold: hold started (in-flight=%d)", n)


@contextlib.contextmanager
def hold():
    """Mark one request as in flight for the duration of the with-block."""
    _take()
    try:
        yield
    finally:
        release()


def release():
    """End one hold. When the count reaches 0, wake any waiting reload.

    Never runs a trigger.
    """
    global _count
    with _cond:
        if _count > 0:
            _count -= 1
        n = _count
        if n == 0:
            _cond.notify_all()
    log.info("reload_hold: hold released (in-flight=%d)", n)


def wait_until_free(filename):
    """Return at once if nothing is held, else wait until the count is 0.

    No timer and no time limit: the wait ends only on release() reaching 0.
    """
    with _cond:
        if _count == 0:
            return
        log.info("reload_hold: reload for %s waits for %d in-flight request(s)",
                 filename, _count)
        while _count > 0:
            _cond.wait()
    log.info("reload_hold: reload for %s may now run", filename)


def install_gate(loop_class=None):
    """Wrap loop_class.trigger_reload so it waits for held requests first.

    Defaults to werkzeug._reloader.ReloaderLoop. Returns True when the gate is
    installed (or already was). If the method is missing, logs a warning and
    changes nothing, so the dashboard still starts.
    """
    global _installed
    if _installed is not None:
        return True
    if loop_class is None:
        try:
            from werkzeug._reloader import ReloaderLoop
        except ImportError:
            log.warning("reload_hold: werkzeug reloader not importable; gate not installed")
            return False
        loop_class = ReloaderLoop
    original = getattr(loop_class, "trigger_reload", None)
    if original is None:
        log.warning("reload_hold: %s has no trigger_reload; gate not installed",
                    getattr(loop_class, "__name__", loop_class))
        return False

    def gated(self, filename):
        wait_until_free(filename)
        return original(self, filename)

    setattr(loop_class, "trigger_reload", gated)
    _installed = (loop_class, original)
    return True


def uninstall_gate():
    """Restore the original trigger_reload method, if the gate is installed."""
    global _installed
    if _installed is None:
        return
    loop_class, original = _installed
    setattr(loop_class, "trigger_reload", original)
    _installed = None


def held_until_sent(view):
    """Decorate a Flask view so its hold lasts until the response is closed.

    On a raised error the hold is released at once and the error re-raised.
    """
    @functools.wraps(view)
    def wrapper(*args, **kwargs):
        _take()
        try:
            response = flask.make_response(view(*args, **kwargs))
        except BaseException:
            release()
            raise
        response.call_on_close(release)
        return response
    return wrapper
