"""The report part of the yield worker's card (routes/pipeline_ops_workers.py): a read of <state dir>/yield-report.json, written by agent-manager-pipeline-ops src/yield-report.js.

`read_report` returns {state: 'missing'} (no file), {state: 'unreadable'} (there, but not a report) or {state: 'ok'|'stale', ...the figures}. 'stale' is older than a day. It never raises and
never writes. Only the figures the card shows are passed on, each checked for its type, so a damaged report cannot put a value in the response that the tab cannot parse.
"""
import json
import os
from datetime import datetime

STALE_AFTER_S = 24 * 3600
TOP_CAUSES = 3
TOP_GROUPS = 3     # the groups of failed first builds the card lists, largest first
IDS_SHOWN = 10     # the task ids listed under one group (the same count as the text report of the pipeline-ops repo)
SCORE_STATES = ("would file", "filed", "stays in tuning", "held for the owner")   # what the pipeline-ops worker says of a scored cause
CHECK_STATES = ("failed", "not run")


def report_path(env, default_dir):
    return os.path.join(str(env.get("YIELD_STATE_DIR") or "").strip() or default_dir, "yield-report.json")


def _count(value):
    if type(value) is not int or value < 0:
        raise ValueError(f"not a count: {value!r}"[:80])
    return value


def _group(g):
    if not isinstance(g["taskIds"], list):
        raise ValueError("taskIds is not a list")
    return {"key": str(g["key"]), "count": _count(g["count"]), "taskIds": [str(i) for i in g["taskIds"]][:IDS_SHOWN]}


def _problem(p):
    if p["state"] not in CHECK_STATES:
        raise ValueError("not a check state")
    return {"check": str(p["check"]), "state": p["state"], "why": None if p.get("why") is None else str(p["why"])[:160]}


def _score(c):
    ran, passed = _count(c["ran"]), _count(c["passed"])
    if passed > ran or c["state"] not in SCORE_STATES or not isinstance(c["problems"], list) or not isinstance(c["taskIds"], list):
        raise ValueError("not a score")
    return {"cause": str(c["cause"]), "verdict": None if c.get("verdict") is None else str(c["verdict"]), "passed": passed, "ran": ran, "state": c["state"],
            "problems": [_problem(p) for p in c["problems"]], "taskIds": [str(i) for i in c["taskIds"]][:IDS_SHOWN]}


def _line(line):
    """The owner's line of the answer score: {share: 0..1, checks: a count}, or None when it is not set or not readable."""
    try:
        share = line["share"]
        if isinstance(share, bool) or not isinstance(share, (int, float)) or not 0 <= share <= 1:
            return None
        return {"share": share, "checks": _count(line["checks"])}
    except Exception:   # noqa: BLE001
        return None


def _scores(data):
    """The answer scores of the causes (src/yield-score.js through the report): (list kept in the report's order, how many entries were dropped). A report without the field is None."""
    if not isinstance(data.get("scores"), list):
        return None, 0
    kept, dropped = [], 0
    for c in data["scores"]:
        try:
            kept.append(_score(c))
        except Exception:   # noqa: BLE001 -- a damaged entry is dropped and counted, the others are shown
            dropped += 1
    return kept, dropped


def _figures(data, now):
    generated = datetime.fromisoformat(data["generatedAt"].replace("Z", "+00:00")).timestamp()
    builds = data["codeBuilds"]
    causes = [{"cause": str(c["cause"]), "count": _count(c["count"])} for c in data["causes"]]
    causes.sort(key=lambda c: (-c["count"], c["cause"]))
    # The groups of failed first builds by stop facts (src/yield-groups.js). A report written before that field existed has none: the card then shows no group block.
    has_groups = "groups" in data
    groups = sorted((_group(g) for g in data["groups"]), key=lambda g: (-g["count"], g["key"])) if has_groups else []
    scores, scores_dropped = _scores(data)
    return {
        "state": "ok" if now - generated <= STALE_AFTER_S else "stale",
        "generatedAt": data["generatedAt"],
        "ageS": max(0, int(now - generated)),
        "pass": _count(builds["pass"]),
        "decided": _count(builds["decided"]),
        "pending": _count(builds["pending"]),
        "topCauses": causes[:TOP_CAUSES],
        "causeCount": len(causes),
        "hasGroups": has_groups,
        "topGroups": groups[:TOP_GROUPS],
        "groupCount": len(groups),
        "hasScores": scores is not None,
        "topScores": (scores or [])[:TOP_CAUSES],
        "scoreCount": len(scores or []),
        "scoreDropped": scores_dropped,
        "scoreLine": _line(data.get("scoreLine")),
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


INVESTIGATE_FILE = "yield-investigate.json"
INVESTIGATE_MODES = ("dry-run", "on", "off")


def read_investigation(env, default_dir):
    """The investigation part of the yield worker's card: a read of <state dir>/yield-investigate.json, written by src/yield-worker.js in the pipeline-ops repo.

    The file keeps one bucket per switch value (YIELD_INVESTIGATE_MODE: dry-run, on, off), each with `models`, {name: {closedAlone, failed, ...}}. The mode shown is the file's own `mode` when it
    has one, else the only bucket when there is exactly one; with several buckets and no `mode` the mode is None (not guessed) and no counts are shown.
    Returns {state: 'missing'} | {state: 'unreadable'} | {state: 'ok', mode, models: [{model, closedAlone, failed}]}. It never raises and never writes.
    """
    path = os.path.join(str(env.get("YIELD_STATE_DIR") or "").strip() or default_dir, INVESTIGATE_FILE)
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data, dict):
            raise ValueError("not an object")
        buckets = [k for k in INVESTIGATE_MODES if isinstance(data.get(k), dict)]
        mode = data.get("mode") if data.get("mode") in INVESTIGATE_MODES else (buckets[0] if len(buckets) == 1 else None)
        models = []
        bucket = data.get(mode) if mode else None
        for name, m in sorted((bucket.get("models") or {}).items()) if isinstance(bucket, dict) and isinstance(bucket.get("models"), dict) else []:
            models.append({"model": str(name), "closedAlone": _count(m.get("closedAlone", 0)), "failed": _count(m.get("failed", 0))})
        return {"state": "ok", "mode": mode, "models": models}
    except FileNotFoundError:
        return {"state": "missing"}
    except Exception:   # noqa: BLE001 -- the Workers tab must never fail because of this panel
        return {"state": "unreadable"}
