"""Self-contained JSON store for the other-project branch cache.

``load_cache`` never raises: a missing, unreadable, non-UTF-8, or invalid JSON
file, or a top level that is not a dict, yields ``{}``.

``save_cache`` writes atomically: JSON goes to a temp file in the same
directory as *path*, which is then moved into place with ``os.replace``. The
temp file is removed on failure and the error is re-raised.
"""

from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path
from typing import Any


def load_cache(path: str | os.PathLike[str]) -> dict[str, Any]:
    """Return the parsed JSON dict stored at *path*, or ``{}`` on any failure."""
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def save_cache(path: str | os.PathLike[str], cache: dict[str, Any]) -> None:
    """Atomically persist *cache* as JSON to *path*."""
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(target.parent), prefix=target.name + ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(cache, fh, indent=2)
        os.replace(tmp, target)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
