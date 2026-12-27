"""The register part of the dead-end register's card (routes/pipeline_ops_workers.py): a read of <state dir>/deadend-register.json, written by agent-manager-pipeline-ops
src/dead-end-register.js. DEADEND_STATE_DIR overrides the folder, as it does for the writer.

`read_register` returns {state: 'ok'|'stale', ageS, card, counts, ledgers} or {state: 'missing'|'unreadable', lastGoodAt}. 'stale' is a register whose inputsNewestAt is later than its
generatedAt. Only `card`, `counts` and `ledgers` are passed on, each value checked for its type; `rows` and every other key stay in the file. It never raises and never writes.
`lastGoodAt` is the time of the last read that worked, kept in memory: it is None again after a dashboard restart until the file is read once.
"""
import json
import os
from datetime import datetime, timezone

_last_good = {}   # register path -> the time of the last good read, seconds


def register_path(env, default_dir):
    return os.path.join(str(env.get("DEADEND_STATE_DIR") or "").strip() or default_dir, "deadend-register.json")


def _count(value):
    if type(value) is not int or value < 0:
        raise ValueError(f"not a count: {value!r}"[:80])
    return value


def _text(value):
    if not isinstance(value, str):
        raise ValueError(f"not text: {value!r}"[:80])
    return value


def _when(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()


def _counted(items, name):
    """[{<name>: text, count}], largest first."""
    if not isinstance(items, list):
        raise ValueError("not a list")
    out = [{name: _text(i[name]), "count": _count(i["count"])} for i in items]
    out.sort(key=lambda i: (-i["count"], i[name]))
    return out


def _card(card):
    oldest = card["oldest"]
    return {
        "total": _count(card["total"]),
        "byCause": _counted(card["byCause"], "cause"),
        "byResponder": _counted(card["byResponder"], "responder"),
        "oldest": None if oldest is None else {"ageS": _count(oldest["ageS"]), "cause": _text(oldest["cause"])},
    }


def _ledger(ledger):
    why = ledger.get("why")
    return {"tool": _text(ledger["tool"]), "state": _text(ledger["state"]), "why": None if why is None else _text(why)[:160]}


def _figures(data, now):
    generated = _when(data["generatedAt"])
    newest = data["inputsNewestAt"]   # null when the writer found no input file
    if not isinstance(data["ledgers"], list):
        raise ValueError("ledgers is not a list")
    return {
        "state": "stale" if newest is not None and _when(newest) > generated else "ok",
        "ageS": max(0, int(now - generated)),
        "card": _card(data["card"]),
        "counts": {str(k): _count(v) for k, v in data["counts"].items()},
        "ledgers": [_ledger(l) for l in data["ledgers"]],
    }


def read_register(env, default_dir, now):
    path = register_path(env, default_dir)
    try:
        with open(path, encoding="utf-8") as f:
            figures = _figures(json.load(f), now)
    except Exception as exc:   # noqa: BLE001 -- the Workers tab must never fail because of this panel
        at = _last_good.get(path)
        return {"state": "missing" if isinstance(exc, FileNotFoundError) else "unreadable",
                "lastGoodAt": None if at is None else datetime.fromtimestamp(at, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")}
    _last_good[path] = now
    return figures
