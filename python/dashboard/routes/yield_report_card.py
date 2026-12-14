"""The report part of the yield worker's card (routes/pipeline_ops_workers.py): a read of <state dir>/yield-report.json, written by agent-manager-pipeline-ops src/yield-report.js.

`read_report` returns {state: 'missing'} (no file), {state: 'unreadable'} (there, but not a report) or {state: 'ok'|'stale', ...the figures}. 'stale' is older than a day. It never raises and
never writes. Only the figures the card shows are passed on, each checked for its type, so a damaged report cannot put a value in the response that the tab cannot parse.
"""
import json
import os
from datetime import datetime

STALE_AFTER_S = 24 * 3600
TOP_CAUSES = 3


def report_path(env, default_dir):
    return os.path.join(str(env.get("YIELD_STATE_DIR") or "").strip() or default_dir, "yield-report.json")


def _count(value):
    if type(value) is not int or value < 0:
        raise ValueError(f"not a count: {value!r}"[:80])
    return value


def _figures(data, now):
    generated = datetime.fromisoformat(data["generatedAt"].replace("Z", "+00:00")).timestamp()
    builds = data["codeBuilds"]
    causes = [{"cause": str(c["cause"]), "count": _count(c["count"])} for c in data["causes"]]
    causes.sort(key=lambda c: (-c["count"], c["cause"]))
    return {
        "state": "ok" if now - generated <= STALE_AFTER_S else "stale",
        "generatedAt": data["generatedAt"],
        "ageS": max(0, int(now - generated)),
        "pass": _count(builds["pass"]),
        "decided": _count(builds["decided"]),
        "pending": _count(builds["pending"]),
        "topCauses": causes[:TOP_CAUSES],
        "causeCount": len(causes),
        "wouldPass": sum(len(g["wouldPass"]) for g in data["gates"]),
        "unreadable": _count(data["records"]["unreadable"]),
    }


def read_report(env, default_dir, now):
    try:
        with open(report_path(env, default_dir), encoding="utf-8") as f:
            return _figures(json.load(f), now)
    except FileNotFoundError:
        return {"state": "missing"}
    except Exception:   # noqa: BLE001 -- the Workers tab must never fail because of this panel
        return {"state": "unreadable"}
