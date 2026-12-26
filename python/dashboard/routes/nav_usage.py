"""FF-1: tab usage store -- opens and visible time per dashboard tab, 7-day window, shared server-side.

One JSON file (nav-state.json in the dashboard state dir) holds, per tab key, per UTC day, the
number of opens and the visible milliseconds:

    {"version": 1, "tabUsage": {"<tabKey>": {"YYYY-MM-DD": {"opens": int, "visibleMs": int}}}}

Phone and desktop POST to the same file, so the counts are shared across devices and survive a
dashboard restart. Day buckets older than 7 days (today and the 6 days before it, UTC) are
dropped on every write. Writes are atomic (temp file in the same dir + fsync + os.replace) and
every read-modify-write holds a thread lock plus an flock on a sibling .lock file, so concurrent
POSTs from several threads or worker processes never lose an update.

Routes:
  POST /api/nav/usage   body {"items": [{"tabKey": str, "opens": int, "visibleMs": int}, ...]}
  GET  /api/nav/state   -> {"tabUsage": {...}} (pruned on read; a read never writes)

Written only on POST: there is no timer or poll anywhere in this module.
"""
import json
import logging
import os
import tempfile
import threading
from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

try:
    import fcntl  # POSIX only; the thread lock still serialises a single process without it
except ImportError:  # pragma: no cover
    fcntl = None

from flask import Blueprint, jsonify, request

logger = logging.getLogger(__name__)

nav_usage_bp = Blueprint("nav_usage", __name__)

WINDOW_DAYS = 7
STATE_FILENAME = "nav-state.json"
STATE_DIR_ENV = "AGENT_MANAGER_DASHBOARD_STATE_DIR"
# Tests (or an operator) may point the store elsewhere; None means "resolve from env / default".
STATE_DIR_OVERRIDE = None

_lock = threading.Lock()


def state_dir() -> Path:
    """The dashboard state dir: the override, else $AGENT_MANAGER_DASHBOARD_STATE_DIR, else
    ~/.local/state/agent-manager/dashboard (the same ~/.local/state/agent-manager root
    plugin_process_manager.py uses for its pids/logs)."""
    if STATE_DIR_OVERRIDE:
        return Path(STATE_DIR_OVERRIDE)
    env = (os.environ.get(STATE_DIR_ENV) or "").strip()
    if env:
        return Path(env)
    home = Path(os.environ.get("HOME") or "~").expanduser()
    return home / ".local" / "state" / "agent-manager" / "dashboard"


def state_path() -> Path:
    return state_dir() / STATE_FILENAME


def empty_state() -> dict:
    return {"version": 1, "tabUsage": {}}


def today_utc() -> date:
    return datetime.now(timezone.utc).date()


def load_state(path: Path) -> dict:
    """The stored state, or the empty shape when the file is missing. A corrupt file is archived
    (renamed to nav-state.json.corrupt-<utc stamp>, never deleted) and the store starts empty."""
    path = Path(path)
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return empty_state()
    try:
        data = json.loads(raw)
        if not isinstance(data, dict) or not isinstance(data.get("tabUsage"), dict):
            raise ValueError("nav-state.json has no tabUsage object")
    except ValueError as exc:
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
        archived = path.with_name(f"{path.name}.corrupt-{stamp}")
        try:
            os.replace(path, archived)
            logger.warning("nav usage: corrupt %s archived to %s (%s); starting empty", path, archived, exc)
        except OSError as mv_exc:
            logger.warning("nav usage: corrupt %s (%s) and could not archive it: %s", path, exc, mv_exc)
        return empty_state()
    data.setdefault("version", 1)
    return data


def prune(state: dict, today: date) -> dict:
    """Drops day buckets older than the 7-day window (today and the 6 days before it) and any
    tab key left with no days. Mutates and returns `state`."""
    cutoff = (today - timedelta(days=WINDOW_DAYS - 1)).isoformat()
    usage = state.get("tabUsage") or {}
    for key in list(usage):
        days = usage[key] if isinstance(usage[key], dict) else {}
        kept = {d: b for d, b in days.items() if isinstance(d, str) and d >= cutoff and isinstance(b, dict)}
        if kept:
            usage[key] = kept
        else:
            del usage[key]
    state["tabUsage"] = usage
    return state


def apply_batch(state: dict, items: list, today: date) -> dict:
    """Adds each item's opens/visibleMs into today's bucket for its tab key, then prunes."""
    usage = state.setdefault("tabUsage", {})
    day = today.isoformat()
    for item in items:
        bucket = usage.setdefault(item["tabKey"], {}).setdefault(day, {"opens": 0, "visibleMs": 0})
        bucket["opens"] = int(bucket.get("opens") or 0) + int(item["opens"])
        bucket["visibleMs"] = int(bucket.get("visibleMs") or 0) + int(item["visibleMs"])
    return prune(state, today)


def write_atomic(path: Path, state: dict) -> None:
    """Temp file in the same dir, fsync, then os.replace: a reader sees the old file or the new
    one, never a half-written one. On any failure the temp file is removed and the error raised."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=str(path.parent),
                                      prefix=f".{path.name}.", suffix=".tmp", delete=False)
    try:
        with tmp:
            json.dump(state, tmp, indent=2, sort_keys=True)
            tmp.flush()
            os.fsync(tmp.fileno())
        os.replace(tmp.name, path)
    except BaseException:
        try:
            os.unlink(tmp.name)
        except OSError:
            pass
        raise


@contextmanager
def _locked(path: Path):
    """Thread lock + an flock on <state file>.lock (covers several dashboard worker processes)."""
    path = Path(path)
    with _lock:
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(path.with_name(path.name + ".lock"), "a") as lockf:
            if fcntl is not None:
                fcntl.flock(lockf.fileno(), fcntl.LOCK_EX)
            try:
                yield
            finally:
                if fcntl is not None:
                    fcntl.flock(lockf.fileno(), fcntl.LOCK_UN)


def record_usage(items: list, today: date | None = None, path: Path | None = None) -> dict:
    """Read-modify-write of the store under the lock; returns the new state."""
    path = Path(path) if path else state_path()
    today = today or today_utc()
    with _locked(path):
        state = apply_batch(load_state(path), items, today)
        write_atomic(path, state)
    return state


def read_usage(today: date | None = None, path: Path | None = None) -> dict:
    """The pruned tabUsage, without writing."""
    path = Path(path) if path else state_path()
    with _locked(path):
        state = load_state(path)
    return prune(state, today or today_utc())["tabUsage"]


# FF-3: the owner's saved nav order, kept in the same nav-state.json beside tabUsage:
#   "order": {"sections": [sectionKey, ...], "tabs": {"<sectionKey>" or "<sectionKey>.<subKey>": [tabKey, ...]}}
# Quick select is computed and always first, so it is never stored. Unknown or removed keys are harmless: the
# client (nav-sections.js applyNavOrder) skips ids that no longer exist and appends new tabs to their home section.
QUICK_SECTION_KEY = "quick"
MAX_ORDER_LIST = 500
MAX_ORDER_GROUPS = 200
MAX_KEY_LEN = 200


def _clean_key_list(value, label: str) -> tuple[list | None, str | None]:
    if not isinstance(value, list):
        return None, f"{label} must be a list"
    if len(value) > MAX_ORDER_LIST:
        return None, f"{label} has too many entries"
    out, seen = [], set()
    for i, k in enumerate(value):
        if not isinstance(k, str) or not k.strip() or len(k) > MAX_KEY_LEN:
            return None, f"{label}[{i}] must be a non-empty string"
        if k not in seen:
            seen.add(k)
            out.append(k)
    return out, None


def validate_order(body) -> tuple[dict | None, str | None]:
    """(order, None) for a valid body {"sections": [...], "tabs": {group: [...]}}, else (None, error).
    Quick select is dropped; duplicates keep their first occurrence."""
    if not isinstance(body, dict):
        return None, "body must be {\"sections\": [...], \"tabs\": {...}}"
    sections, err = _clean_key_list(body.get("sections", []), "sections")
    if err:
        return None, err
    tabs_in = body.get("tabs", {})
    if not isinstance(tabs_in, dict) or len(tabs_in) > MAX_ORDER_GROUPS:
        return None, "tabs must be an object of section -> list of tab keys"
    tabs = {}
    for group, keys in tabs_in.items():
        if not isinstance(group, str) or not group.strip() or len(group) > MAX_KEY_LEN:
            return None, "tabs has an invalid section key"
        if group == QUICK_SECTION_KEY:
            continue
        cleaned, err = _clean_key_list(keys, f"tabs[{group}]")
        if err:
            return None, err
        tabs[group] = cleaned
    return {"sections": [s for s in sections if s != QUICK_SECTION_KEY], "tabs": tabs}, None


def save_order(order: dict, path: Path | None = None) -> dict:
    """Replaces the stored order (read-modify-write under the lock, atomic write); tabUsage is untouched."""
    path = Path(path) if path else state_path()
    with _locked(path):
        state = load_state(path)
        state["order"] = order
        write_atomic(path, state)
    return order


def clear_order(path: Path | None = None) -> None:
    """Reset: removes the stored order so the default (FF-2) order shows again."""
    path = Path(path) if path else state_path()
    with _locked(path):
        state = load_state(path)
        if "order" in state:
            del state["order"]
            write_atomic(path, state)


def read_order(path: Path | None = None):
    """The stored order, or None when there is none (or it is not a well-formed object)."""
    path = Path(path) if path else state_path()
    with _locked(path):
        state = load_state(path)
    order = state.get("order")
    if isinstance(order, dict):
        cleaned, err = validate_order(order)
        return None if err else cleaned
    return None


def _is_count(v) -> bool:
    return isinstance(v, int) and not isinstance(v, bool) and v >= 0


def validate_items(body) -> tuple[list | None, str | None]:
    """(items, None) for a valid body, else (None, error message)."""
    if not isinstance(body, dict) or not isinstance(body.get("items"), list):
        return None, "body must be {\"items\": [...]}"
    items = []
    for i, item in enumerate(body["items"]):
        if not isinstance(item, dict):
            return None, f"items[{i}] must be an object"
        key = item.get("tabKey")
        if not isinstance(key, str) or not key.strip():
            return None, f"items[{i}].tabKey must be a non-empty string"
        for field in ("opens", "visibleMs"):
            if not _is_count(item.get(field)):
                return None, f"items[{i}].{field} must be a non-negative integer"
        items.append({"tabKey": key, "opens": item["opens"], "visibleMs": item["visibleMs"]})
    return items, None


@nav_usage_bp.route("/api/nav/usage", methods=["POST"])
def api_nav_usage():
    # sendBeacon posts a Blob whose content type may not be application/json, so parse regardless.
    body = request.get_json(force=True, silent=True)
    items, err = validate_items(body)
    if err:
        return jsonify({"ok": False, "error": err}), 400
    try:
        record_usage(items)
    except OSError as exc:
        logger.error("nav usage: could not write %s: %s", state_path(), exc)
        return jsonify({"ok": False, "error": "could not write nav usage"}), 500
    return jsonify({"ok": True})


@nav_usage_bp.route("/api/nav/state", methods=["GET"])
def api_nav_state():
    try:
        usage = read_usage()
        order = read_order()
    except OSError as exc:
        logger.error("nav usage: could not read %s: %s", state_path(), exc)
        return jsonify({"error": "could not read nav usage"}), 500
    payload = {"tabUsage": usage}
    if order is not None:
        payload["order"] = order
    return jsonify(payload)


@nav_usage_bp.route("/api/nav/order", methods=["POST"])
def api_nav_order_save():
    body = request.get_json(force=True, silent=True)
    order, err = validate_order(body)
    if err:
        return jsonify({"ok": False, "error": err}), 400
    try:
        save_order(order)
    except OSError as exc:
        logger.error("nav order: could not write %s: %s", state_path(), exc)
        return jsonify({"ok": False, "error": "could not write nav order"}), 500
    return jsonify({"ok": True, "order": order})


@nav_usage_bp.route("/api/nav/order", methods=["DELETE"])
@nav_usage_bp.route("/api/nav/order/reset", methods=["POST"])
def api_nav_order_reset():
    try:
        clear_order()
    except OSError as exc:
        logger.error("nav order: could not reset %s: %s", state_path(), exc)
        return jsonify({"ok": False, "error": "could not reset nav order"}), 500
    return jsonify({"ok": True, "order": None})
