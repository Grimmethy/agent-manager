"""Self-contained JSON store for the other-project branch cache.

``load_cache`` never raises: a missing, unreadable, non-UTF-8, or invalid JSON
file, or a top level that is not a dict, yields ``{}``. Entries whose shape is
wrong (not a dict, or without a ``branches`` list and a ``held`` list) are
dropped; the remaining valid entries are returned.

``save_cache`` writes atomically: JSON goes to a temp file in the same
directory as *path*, which is then moved into place with ``os.replace``. Only
the persistent entry keys (``branches`` and ``held``) are written; any other
key (for example ``error``, ``retry``, ``ts``) is transient and is dropped. The
parent directory must already exist; it is not created. The temp file is removed
on failure and the error is re-raised.
"""

from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path
from typing import Any

ENTRY_KEYS = ("branches", "held")
TEMP_PREFIX = ".branch_cache."
TEMP_SUFFIX = ".tmp"


def _valid_entry(value: Any) -> bool:
    return (
        isinstance(value, dict)
        and isinstance(value.get("branches"), list)
        and isinstance(value.get("held"), list)
    )


def load_cache(path: str | os.PathLike[str]) -> dict[str, Any]:
    """Return the valid entries stored at *path*, or ``{}`` on any failure."""
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(data, dict):
        return {}
    return {
        key: {"branches": value["branches"], "held": value["held"]}
        for key, value in data.items()
        if _valid_entry(value)
    }


def save_cache(path: str | os.PathLike[str], cache: dict[str, Any]) -> None:
    """Atomically persist *cache* as JSON to *path*, keeping only persistent keys."""
    target = Path(path)
    clean = {
        key: {name: value.get(name, []) for name in ENTRY_KEYS}
        for key, value in cache.items()
    }
    fd, tmp = tempfile.mkstemp(
        dir=str(target.parent), prefix=TEMP_PREFIX, suffix=TEMP_SUFFIX
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(clean, fh, indent=2)
        os.replace(tmp, str(target))
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
