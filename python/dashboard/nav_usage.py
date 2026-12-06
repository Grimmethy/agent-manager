"""Server-side nav (tab) usage store: per-UTC-day, per-tabKey open counts and visible ms,
kept over a 7-day window. Writes are serialized by a module-level lock and land via
temp file + fsync + os.replace so a crash never leaves a half-written state file.

Day keys are UTC ISO dates (YYYY-MM-DD), the same convention as routes/failures.py _trend().
"""

import json
import os
import tempfile
import threading
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from flask import Blueprint, current_app, jsonify, request

WINDOW_DAYS = 7
_LOCK = threading.Lock()

nav_bp = Blueprint("nav_usage", __name__)


class NavUsageValidationError(ValueError):
    """Raised for any invalid batch; the route maps it to HTTP 400 for the whole batch."""


def _today_key():
    return datetime.now(timezone.utc).date().isoformat()


def load(path):
    """Return the stored state dict, or {} when the file does not exist yet."""
    p = Path(path)
    if not p.is_file():
        return {}
    data = json.loads(p.read_text(encoding="utf-8"))
    return data if isinstance(data, dict) else {}


def _is_nonneg_int(value):
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def _validate_batch(batch):
    if not isinstance(batch, list):
        raise NavUsageValidationError("batch must be a list of items")
    for i, item in enumerate(batch):
        if not isinstance(item, dict):
            raise NavUsageValidationError(f"item {i} must be an object")
        tab_key = item.get("tabKey")
        if not isinstance(tab_key, str) or not tab_key.strip():
            raise NavUsageValidationError(f"item {i}: tabKey must be a non-empty string")
        for field in ("opens", "visibleMs"):
            if not _is_nonneg_int(item.get(field)):
                raise NavUsageValidationError(f"item {i}: {field} must be a non-negative integer")


def apply_batch(state, batch, today):
    """Add every item's counts into state[today][tabKey]. Validates the whole batch first,
    so an invalid item leaves state untouched (no partial apply)."""
    _validate_batch(batch)
    day = state.setdefault(today, {})
    for item in batch:
        bucket = day.setdefault(item["tabKey"], {"opens": 0, "visibleMs": 0})
        bucket["opens"] += item["opens"]
        bucket["visibleMs"] += item["visibleMs"]
    return state


def prune(state, today):
    """Keep only the WINDOW_DAYS day keys ending at today (today and the 6 prior UTC days)."""
    end = date.fromisoformat(today)
    keep = {(end - timedelta(days=back)).isoformat() for back in range(WINDOW_DAYS)}
    for key in list(state):
        if key not in keep:
            del state[key]
    return state


def write_atomic(path, state):
    """Write state as JSON via a same-directory temp file, fsync, then os.replace."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=path.name + ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(state, fh, indent=2)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, str(path))
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def record_batch(path, batch, today):
    """Read-modify-prune-write under the module lock. Raises NavUsageValidationError before
    any write, so a rejected batch never changes the stored file."""
    with _LOCK:
        state = load(path)
        apply_batch(state, batch, today)
        prune(state, today)
        write_atomic(path, state)
        return state


def _state_path():
    return current_app.config["NAV_USAGE_STATE_PATH"]


@nav_bp.route("/api/nav/usage", methods=["POST"])
def api_nav_usage_post():
    body = request.get_json(silent=True)
    batch = body.get("batch") if isinstance(body, dict) else body
    try:
        record_batch(_state_path(), batch, _today_key())
    except NavUsageValidationError as exc:
        return jsonify(description=str(exc)), 400
    return jsonify(ok=True)


@nav_bp.route("/api/nav/state", methods=["GET"])
def api_nav_state_get():
    state = prune(load(_state_path()), _today_key())
    return jsonify(state)
