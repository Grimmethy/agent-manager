"""The overseer's card on the Workers tab (routes/pipeline_ops_workers.py): what happened to the parked tasks.

Counts come from the overseer ledger's PARKED rows (agent-manager-pipeline-ops src/overseer-parked-*.js writes them; every step is off by default there),
one per task: archived, moved (filed again in the right project) and retried (requeued). "Waiting on you" is the owner-holds reader's count. With no
PARKED row there is no card, so nothing shows until a step has run. Never writes.
"""
import json
import os

from routes.owner_holds import _read_overseer_holds, overseer_ledger_path

# (step, action) -> the card's count.
COUNTED = {("archive", "archived"): "archived", ("refile", "refiled"): "moved", ("retry", "requeued"): "retried",
           ("reground", "requeued"): "retried", ("fix-group", "requeued"): "retried"}

_cache = {"key": None, "value": None}


def _count(env):
    ids = {name: set() for name in ("archived", "moved", "retried")}
    seen = False
    with open(overseer_ledger_path(env), errors="replace") as fh:
        for line in fh:
            if '"PARKED"' not in line:
                continue
            try:
                r = json.loads(line)
            except ValueError:
                continue
            if r.get("outcome") != "PARKED":
                continue
            seen = True
            name = COUNTED.get((r.get("step"), r.get("action")))
            if name and r.get("taskId"):
                ids[name].add(r["taskId"])
    return {name: len(found) for name, found in ids.items()} if seen else None


def overseer_card(env=None):
    """{configured: False}, or {configured: True, name, parked: {archived, moved, retried, waiting}}; waiting is None when it cannot be read."""
    env = os.environ if env is None else env
    try:
        path = overseer_ledger_path(env)
        st = os.stat(path)
        key = (path, st.st_mtime_ns, st.st_size)
        if _cache["key"] == key:
            return _cache["value"]
        counts = _count(env)
    except OSError:
        return {"configured": False, "name": "overseer"}
    if counts is None:
        value = {"configured": False, "name": "overseer"}
    else:
        try:
            counts["waiting"] = len(_read_overseer_holds(env))
        except Exception:  # noqa: BLE001 -- the Workers tab must never fail because of this card
            counts["waiting"] = None
        value = {"configured": True, "name": "overseer", "parked": counts}
    _cache.update(key=key, value=value)
    return value
