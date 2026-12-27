"""Owner-holds row builder: one row per thing waiting on the owner.

Aggregates five sources into a single list of rows the owner cares about:

  1. Parked holds (HOLD-FOR-OWNER outcomes from the stalled-task worker's ledger, or with OVERSEER_OWNER_HOLDS=on the
     overseer ledger's owner questions)
  2. Needs-Work holds (HOLD-FOR-OWNER outcomes from the needswork worker's ledger)
  3. Awaiting-confirm tasks (queue/awaiting-confirm/*.json owned by the current user)
  4. Hub ownerGates (hubs in coordinating phase with an open ownerGate)
  5. Worker switches in dry-run (one row per switch file under the switch directory)

Event, not poll (ADR-0024): no timer of its own; it reads files the workers
rewrite on each tick and invalidates its cache when any of those files change
mtime. A missing file, a torn line, or an unreadable directory each just leave
that part out, and with nothing at all the payload is {configured: False} and
the row stays hidden.

  switch_dir  directory of per-worker switch files (one per worker, each is a
              small JSON with {disabled, disabledAt}); one row per file in
              dry-run mode
  queue_dir   the queue root (e.g. ~/.local/state/agent-manager/queue)
  state_dir   the pipeline-ops state directory for trigger/ledger paths
  hub_index   path to the hub index JSON (or None to skip source 4)
"""
import json
import os
import time
from datetime import datetime, timezone
from pathlib import Path

from flask import Blueprint, jsonify

from routes.worker_trigger import read_trigger

owner_holds_bp = Blueprint("owner-holds-bp", __name__)

SWITCH_DIR_ENV = "OWNER_HOLDS_SWITCH_DIR"
QUEUE_DIR_ENV = "AGENT_MANAGER_PIPELINE_DIR"
STATE_DIR = os.path.join(os.path.expanduser("~"), ".local", "state", "pipeline-ops")
HUB_INDEX_ENV = "HUB_INDEX_PATH"
DEFAULT_HUB_INDEX = os.path.join(STATE_DIR, "hub-index.json")
CACHE_TTL_S = 2

_switch_cache = {"key": None, "value": None, "ts": 0}


def switch_dir_path(env=None):
    env = os.environ if env is None else env
    return str(env.get(SWITCH_DIR_ENV) or "").strip() or os.path.join(
        os.path.expanduser("~"), ".local", "state", "pipeline-ops", "switches"
    )


def queue_dir(env=None):
    env = os.environ if env is None else env
    p = env.get(QUEUE_DIR_ENV)
    if p:
        return Path(p)
    home = Path(env.get("HOME") or "~").expanduser()
    return home / ".local" / "state" / "agent-manager" / "queue"


def hub_index_path(env=None):
    env = os.environ if env is None else env
    return str(env.get(HUB_INDEX_ENV) or "").strip() or DEFAULT_HUB_INDEX


def stalled_ledger_path(env=None):
    env = os.environ if env is None else env
    return (
        env.get("STALLED_LEDGER_PATH")
        or os.path.join(STATE_DIR, "stalled-ledger.jsonl")
    )


def needswork_ledger_path(env=None):
    env = os.environ if env is None else env
    return (
        env.get("NEEDSWORK_LEDGER_PATH")
        or os.path.join(STATE_DIR, "needswork-ledger.jsonl")
    )


# Parked holds from the overseer ledger (Feature Forge FF-39). Off by default: OVERSEER_OWNER_HOLDS=on reads them there instead of the stalled
# ledger; dry-run keeps the stalled rows and only says how many the overseer ledger would give.
def overseer_holds_mode(env):
    m = str(env.get("OVERSEER_OWNER_HOLDS") or "").strip().lower()
    return m if m in ("on", "dry-run") else "off"


def overseer_ledger_path(env=None):
    env = os.environ if env is None else env
    return str(env.get("AGENT_MANAGER_OVERSEER_LEDGER") or "").strip() or os.path.join(
        env.get("HOME") or os.path.expanduser("~"), ".local", "state", "agent-manager", "overseer-ledger.jsonl"
    )


def _queue_dirs(env):
    """{project label: its queue folder} from the registered projects."""
    path = env.get("AGENT_MANAGER_PROJECTS_PATH") or str(Path(__file__).resolve().parents[3] / "projects.json")
    with open(path) as fh:
        entries = json.load(fh)
    return {e["label"]: Path(e.get("pipelineDir") or e["repoRoot"]) / "queue" for e in entries if isinstance(e, dict) and e.get("repoRoot")}


def _still_parked(qdir, row):
    ids = {str(row.get("key") or ""), str(row.get("taskId") or "")} - {""}
    return any((qdir / state / f"{i}.json").is_file() for state in ("needs-clarification", "blocked") for i in ids)


def _read_overseer_holds(env):
    """One row per task the overseer asks the owner about and that is still parked. The newest row gives the text, the first one the age,
    so a question asked again each day stays one row that keeps ageing."""
    asked, since = {}, {}
    with open(overseer_ledger_path(env), errors="replace") as fh:
        for line in fh:
            if '"ASK-OWNER"' not in line:
                continue
            try:
                r = json.loads(line)
            except ValueError:
                continue
            if r.get("outcome") != "ASK-OWNER" or not r.get("repo") or not r.get("key"):
                continue
            key = (r["repo"], r["key"])
            asked[key] = r
            since.setdefault(key, r.get("at"))
    queues = _queue_dirs(env)
    now = time.time()
    holds = []
    for key, r in asked.items():
        qdir = queues.get(key[0])
        if r.get("action") == "bot-answer" or qdir is None or not _still_parked(qdir, r):
            continue
        ts = _parse_ts(since[key])
        holds.append(
            {
                "source": "stalled",
                "taskId": r.get("taskId") or r["key"],
                "project": r["repo"],
                "question": r.get("reason"),
                "mode": r.get("mode", "dry-run"),
                "ageS": max(0, int(now - ts)) if ts is not None else None,
                "at": since[key],
            }
        )
    return holds


def _read_parked_holds(env):
    """Source 1, from whichever ledger the switch names."""
    if overseer_holds_mode(env) == "on":
        return _safe(lambda: _read_overseer_holds(env), [])
    return _read_stalled_holds(env)


def _parse_ts(s):
    try:
        return datetime.fromisoformat(str(s).replace("Z", "+00:00")).timestamp()
    except (ValueError, TypeError):
        return None


def _safe(fn, default):
    try:
        return fn()
    except Exception:  # noqa: BLE001 -- the row must never fail to load
        return default


def _read_switches_in_dir(path):
    """Every file in `path` is a worker switch; return [{name, disabled, disabledAt, mode}]."""
    out = []
    if not os.path.isdir(path):
        return out
    for f in sorted(os.listdir(path)):
        full = os.path.join(path, f)
        if not os.path.isfile(full):
            continue
        try:
            with open(full) as fh:
                data = json.load(fh)
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict):
            continue
        disabled = bool(data.get("disabled"))
        mode = "dry-run" if disabled else "on"
        out.append(
            {
                "source": "switch",
                "name": f,
                "disabled": disabled,
                "disabledAt": data.get("disabledAt"),
                "mode": mode,
            }
        )
    return out


def _read_stalled_holds(env):
    """Source 1: stalled-task worker's HOLD-FOR-OWNER outcomes."""
    from routes.stalled_worker import read_ledger_tail, decisions, _parse_ts as _p

    path = stalled_ledger_path(env)
    rows = _safe(lambda: read_ledger_tail(path), [])
    if not rows:
        return []
    ds = _safe(lambda: decisions(rows), [])
    now = time.time()
    holds = []
    for r in ds:
        if r.get("outcome") != "HOLD-FOR-OWNER":
            continue
        ts = _p(r.get("at"))
        holds.append(
            {
                "source": "stalled",
                "taskId": r.get("taskId"),
                "project": r.get("project"),
                "question": r.get("question"),
                "mode": r.get("mode", "dry-run"),
                "ageS": max(0, int(now - ts)) if ts is not None else None,
                "at": r.get("at"),
            }
        )
    return holds


def _read_needswork_holds(env):
    """Source 2: needswork worker's HOLD-FOR-OWNER outcomes."""
    from routes.needswork_worker import read_ledger_tail, decisions, _parse_ts as _p

    path = needswork_ledger_path(env)
    rows = _safe(lambda: read_ledger_tail(path), [])
    if not rows:
        return []
    ds = _safe(lambda: decisions(rows), [])
    now = time.time()
    holds = []
    for r in ds:
        if r.get("outcome") != "HOLD-FOR-OWNER":
            continue
        ts = _p(r.get("at"))
        holds.append(
            {
                "source": "needswork",
                "branch": r.get("branch"),
                "project": r.get("project"),
                "question": r.get("question") or r.get("reason"),
                "mode": r.get("mode", "dry-run"),
                "ageS": max(0, int(now - ts)) if ts is not None else None,
                "at": r.get("at"),
            }
        )
    return holds


def _read_awaiting_confirm(env):
    """Source 3: tasks in queue/awaiting-confirm/*.json."""
    qdir = queue_dir(env) / "awaiting-confirm"
    if not qdir.is_dir():
        return []
    rows = []
    for f in sorted(qdir.glob("*.json")):
        try:
            with open(f) as fh:
                data = json.load(fh)
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict):
            continue
        rows.append(
            {
                "source": "awaiting-confirm",
                "taskId": data.get("id") or f.stem,
                "title": data.get("title"),
                "project": data.get("project"),
                "mode": "on",
                "ageS": None,
                "at": None,
            }
        )
    return rows


def _read_hub_owner_gates(env):
    """Source 4: hubs with an open ownerGate."""
    path = hub_index_path(env)
    try:
        st = os.stat(path)
    except OSError:
        return []
    try:
        with open(path) as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return []
    if not isinstance(data, dict):
        return []
    gates = data.get("ownerGates") if isinstance(data.get("ownerGates"), list) else []
    out = []
    for g in gates:
        if not isinstance(g, dict) or not g.get("open"):
            continue
        out.append(
            {
                "source": "hub-ogate",
                "taskId": g.get("hubId") or g.get("id"),
                "title": g.get("title"),
                "project": g.get("project"),
                "mode": "on",
                "ageS": None,
                "at": g.get("openedAt"),
            }
        )
    return out


def _read_dry_run_switches(env):
    """Source 5: one row per worker switch file in the switch directory."""
    path = switch_dir_path(env)
    return _read_switches_in_dir(path)


def _cache_key_for(paths):
    """A cache key derived from each path's (mtime_ns, size)."""
    parts = []
    for p in paths:
        try:
            st = os.stat(p)
            parts.append((p, st.st_mtime_ns, st.st_size))
        except OSError:
            parts.append((p, 0, 0))
    return tuple(parts)


def build_owner_holds(env=None):
    """Build the aggregated owner-holds row. Never raises."""
    env = os.environ if env is None else env
    now = time.time()

    stale_paths = [
        stalled_ledger_path(env),
        needswork_ledger_path(env),
        hub_index_path(env),
        switch_dir_path(env),
    ]
    if overseer_holds_mode(env) != "off":
        stale_paths.append(overseer_ledger_path(env))
    qdir = queue_dir(env) / "awaiting-confirm"
    if qdir.is_dir():
        for f in qdir.iterdir():
            if f.is_file():
                stale_paths.append(str(f))

    key = _cache_key_for(stale_paths)
    if _switch_cache["key"] == key and (now - _switch_cache["ts"]) < CACHE_TTL_S:
        return _switch_cache["value"]

    all_rows = []
    all_rows.extend(_read_parked_holds(env))
    all_rows.extend(_read_needswork_holds(env))
    all_rows.extend(_read_awaiting_confirm(env))
    all_rows.extend(_read_hub_owner_gates(env))
    all_rows.extend(_read_dry_run_switches(env))

    if not all_rows:
        value = {"configured": False}
    else:
        value = {
            "configured": True,
            "total": len(all_rows),
            "bySource": {
                "stalled": sum(1 for r in all_rows if r["source"] == "stalled"),
                "needswork": sum(1 for r in all_rows if r["source"] == "needswork"),
                "awaiting-confirm": sum(
                    1 for r in all_rows if r["source"] == "awaiting-confirm"
                ),
                "hub-ogate": sum(1 for r in all_rows if r["source"] == "hub-ogate"),
                "switch": sum(1 for r in all_rows if r["source"] == "switch"),
            },
            "rows": all_rows,
        }

    if overseer_holds_mode(env) == "dry-run":
        value = dict(value, overseerParked=len(_safe(lambda: _read_overseer_holds(env), [])))

    _switch_cache["key"] = key
    _switch_cache["value"] = value
    _switch_cache["ts"] = now
    return value


@owner_holds_bp.route("/api/owner-holds")
def api_owner_holds():
    """The aggregated owner-holds row for the dashboard."""
    return jsonify(build_owner_holds())
