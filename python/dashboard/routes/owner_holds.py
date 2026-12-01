"""Owner-holds rows and one-shot announce.

The owner-holds panel lists tasks the owner is holding on to (e.g. HOLD-FOR-OWNER)
and, when a new row appears, fires a single ntfy announcement so the owner notices
without being paged repeatedly.

One-shot semantics: ``notify/announced_ids.json`` (next to ``notify/notify-log.jsonl``
in the notify folder) stores the set of row ids already announced. Each id is
announced exactly once, ever, across restarts. No Node process is spawned when
there are no new rows.

  announce_state_file  notify/announced_ids.json (array of announced row ids)
  notify_log_path      notify/notify-log.jsonl
  node_script          src/notify.js
  owner_holds_rows     the rows built here, after which announce is triggered
  announce_once_key    row id (used to dedupe per-row)

The notify folder path is the same one ``src/notify.js`` uses:
``$AGENT_MANAGER_NOTIFY_DIR`` if set, else ``$AGENT_MANAGER_PIPELINE_DIR/notify``.
"""
import json
import os
import subprocess
from pathlib import Path

from flask import Blueprint, jsonify

owner_holds_bp = Blueprint("owner-holds-bp", __name__)

NODE_TIMEOUT_S = 10
ANNOUNCE_STATE_FILE = "announced_ids.json"


def _notify_dir(env=None):
    """Where state and log live. Mirrors src/notify.js configFrom()."""
    env = os.environ if env is None else env
    pipeline = (env.get("AGENT_MANAGER_PIPELINE_DIR") or "").strip()
    direct = (env.get("AGENT_MANAGER_NOTIFY_DIR") or "").strip()
    if direct:
        return direct
    if pipeline:
        return os.path.join(pipeline, "notify")
    return os.path.join(os.path.expanduser("~"), ".local", "state", "agent-manager", "notify")


def _state_file(env=None):
    return os.path.join(_notify_dir(env), ANNOUNCE_STATE_FILE)


def _load_announced(env=None):
    """Return the current announced-id set. Never raises; empty set on any failure."""
    path = _state_file(env)
    try:
        with open(path) as f:
            data = json.load(f)
        if isinstance(data, list):
            return {str(x) for x in data if x is not None}
        if isinstance(data, dict):
            return {str(x) for x in data.get("ids", []) if x is not None}
        return set()
    except (OSError, ValueError):
        return set()


def _save_announced(ids, env=None):
    """Write the announced-id set back to the state file. Never raises."""
    path = _state_file(env)
    parent = os.path.dirname(path) or "."
    try:
        os.makedirs(parent, exist_ok=True)
        tmp = f"{path}.{os.getpid()}.tmp"
        with open(tmp, "w") as f:
            json.dump(sorted(ids), f)
            f.write("\n")
        os.replace(tmp, path)
    except OSError:
        pass


def _announce_one(question, key, env=None):
    """Fire one urgent announce for a single row. Never raises; returns True on success."""
    node_script = str(Path(__file__).resolve().parent.parent.parent / "src" / "notify.js")
    args = ["node", node_script, "--level", "urgent", "--key", f"owner-hold:{key}", "--title", str(question).strip()]
    try:
        done = subprocess.run(args, capture_output=True, text=True, timeout=NODE_TIMEOUT_S, env=env or os.environ.copy())
        return done.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def build_owner_holds_rows(rows=None):
    """Build the owner-holds panel rows from supplied input (or an empty list).

    Each row is a dict with at least ``id`` (the announce_once_key) and ``question``.
    Callers pass rows they have already assembled; this function is the single
    place that shapes them and decides whether to announce.
    """
    if rows is None:
        return []
    out = []
    for r in rows:
        if not isinstance(r, dict):
            continue
        item = {"id": str(r.get("id", "")), "question": str(r.get("question", "")), "status": r.get("status"),
                "title": r.get("title"), "project": r.get("project"), "hub": r.get("hub")}
        if item["id"]:
            out.append(item)
    return out


def announce_owner_holds(rows, env=None):
    """Announce every row whose id has not been announced before.

    Zero new rows -> zero Node processes, zero state writes.
    Returns ``{"announced": int, "skipped": int, "new_ids": [str]}``.
    """
    if not rows:
        return {"announced": 0, "skipped": 0, "new_ids": []}
    announced_set = _load_announced(env)
    new_rows = [r for r in rows if r.get("id") and str(r["id"]) not in announced_set]
    if not new_rows:
        return {"announced": 0, "skipped": len(rows), "new_ids": []}
    new_ids = []
    for r in new_rows:
        key = str(r["id"])
        question = r.get("question") or r.get("title") or f"hold:{key}"
        if _announce_one(question, key, env=env):
            new_ids.append(key)
    _save_announced(announced_set | set(new_ids), env=env)
    return {"announced": len(new_ids), "skipped": len(rows) - len(new_ids), "new_ids": new_ids}


@owner_holds_bp.route("/api/owner-holds")
def api_owner_holds():
    """The owner-holds panel payload. See module docstring."""
    rows = build_owner_holds_rows()
    announce_owner_holds(rows)
    return jsonify({"rows": rows, "announce_state_file": _state_file()})
