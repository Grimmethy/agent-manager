"""Disk I/O start gate for the Forge Start button.

Pure decision logic: no file reads, no process spawns, no sleeps of its own.
The caller injects the pressure reader (read_avg60) and the sleep function.
"""

import math

DEFAULT_LIMIT = 80
DEFAULT_ATTEMPTS = 3
RETRY_SECONDS = 5

_REMEDY_REFUSED = (
    "Pause the queue or wait for I/O to fall below 80%, then press Start again."
)
_REMEDY_UNREADABLE = (
    "Check that the disk pressure reading is available, then press Start again."
)


def _unreadable(detail):
    return {
        "ok": False,
        "reason": "disk pressure could not be read" + (f" ({detail})" if detail else ""),
        "remedy": _REMEDY_UNREADABLE,
    }


def _is_number(value):
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(value)
    )


def decide(avg10, avg60, limit=DEFAULT_LIMIT):
    """Refuse only when avg60 is at or above limit. avg10 is never a refusal input."""
    if not _is_number(avg60):
        return _unreadable(None)
    if avg60 >= limit:
        return {
            "ok": False,
            "reason": (
                f"disk I/O pressure avg60 is {avg60:.1f}, "
                f"at or above the limit of {limit:g}"
            ),
            "remedy": _REMEDY_REFUSED,
        }
    return {
        "ok": True,
        "reason": (
            f"disk I/O pressure avg60 is {avg60:.1f}, "
            f"below the limit of {limit:g}"
        ),
        "remedy": "",
    }


def settle(read_avg60, attempts=DEFAULT_ATTEMPTS, *, sleep_fn):
    """Bounded retry: one reading per attempt, sleep_fn between attempts.

    Returns the first ok decision, or the last decision after all attempts.
    """
    total = max(1, int(attempts))
    last = None
    for index in range(total):
        try:
            reading = read_avg60()
        except Exception as exc:  # unreadable pressure never fails open
            last = _unreadable(type(exc).__name__)
        else:
            last = decide(None, reading)
        if last["ok"]:
            return last
        if index < total - 1:
            sleep_fn(RETRY_SECONDS)
    return last
