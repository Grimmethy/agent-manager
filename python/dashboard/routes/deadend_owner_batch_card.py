"""The dead-end OWNER BATCH on the dead-end register's card (FF-33): a read of <state dir>/deadend-owner-batch.json, written by agent-manager-pipeline-ops
src/dead-end-register.js from src/dead-end-responder.js. DEADEND_STATE_DIR overrides the folder, as it does for the writer.

`read_owner_batch` returns the causes with their background and counts, without the cases: {state: 'ok', writtenAt, writtenAgeS, total, new, older, olderThanDays, failedCalls,
groups: [{cause, background, count, new, old}]} or {state: 'missing'|'unreadable', lastGoodAt}. `read_owner_batch_page` returns one page of one cause's cases, so a list of a
thousand cases is never sent whole. A case is new when its batchedAt is the time the file was written (the writer gives new cases that time). `failedCalls` is the register's
card.toolCallFailed (open cases where a tool's own call failed: they stay with that tool, so they are not in the batch); None when the register cannot be read.
The file is rewritten only when the list of cases changes, so an old write time is not a fault. Both readers check every value's type, never raise and never write.
"""
import json
import os
from datetime import datetime, timezone

from routes.deadend_register_card import _count, _text, _when, register_path

PAGE_SIZE = 20

_last_good = {}   # batch path -> the time of the last good read, seconds


def batch_path(env, default_dir):
    return os.path.join(str(env.get("DEADEND_STATE_DIR") or "").strip() or default_dir, "deadend-owner-batch.json")


def _maybe_text(value):
    return None if value is None else _text(value)


def _flag(value):
    if not isinstance(value, bool):
        raise ValueError(f"not true or false: {value!r}"[:80])
    return value


def _list(value):
    if not isinstance(value, list):
        raise ValueError("not a list")
    return value


def _case(case):
    return {
        "key": _text(case["key"]),
        "kind": _text(case["kind"]),
        "title": _maybe_text(case.get("title")),
        "question": _maybe_text(case.get("question")),
        "batchedAt": _text(case["batchedAt"]),
        "old": _flag(case["older"]),
        "ran": [{"tool": _text(r["tool"]), "said": _text(r["said"])} for r in _list(case["ran"])],
    }


def _parse(data):
    written = _text(data["generatedAt"])
    _when(written)
    limit = data["olderThanDays"]
    if limit is not None and (type(limit) not in (int, float) or limit <= 0):
        raise ValueError("olderThanDays is not a number of days")
    groups = []
    for g in _list(data["groups"]):
        cases = [_case(c) for c in _list(g["cases"])]
        for c in cases:
            c["new"] = c["batchedAt"] == written
        groups.append({"cause": _text(g["cause"]), "background": _text(g["background"]), "cases": cases})
    return {"writtenAt": written, "total": _count(data["total"]), "new": _count(data["new"]), "older": _count(data["older"]),
            "olderThanDays": limit, "groups": groups}


def _load(env, default_dir, now):
    """-> (parsed batch, None) or (None, the missing/unreadable answer)."""
    path = batch_path(env, default_dir)
    try:
        with open(path, encoding="utf-8") as f:
            batch = _parse(json.load(f))
    except Exception as exc:   # noqa: BLE001 -- the Workers tab must never fail because of this panel
        at = _last_good.get(path)
        return None, {"state": "missing" if isinstance(exc, FileNotFoundError) else "unreadable",
                      "lastGoodAt": None if at is None else datetime.fromtimestamp(at, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")}
    _last_good[path] = now
    return batch, None


def _failed_calls(env, default_dir):
    try:
        with open(register_path(env, default_dir), encoding="utf-8") as f:
            return _count(json.load(f)["card"]["toolCallFailed"])
    except Exception:   # noqa: BLE001 -- the count is shown as 'not recorded'
        return None


def read_owner_batch(env, default_dir, now):
    batch, bad = _load(env, default_dir, now)
    if bad:
        return bad
    groups = [{"cause": g["cause"], "background": g["background"], "count": len(g["cases"]),
               "new": sum(c["new"] for c in g["cases"]), "old": sum(c["old"] for c in g["cases"])} for g in batch["groups"]]
    return {**batch, "state": "ok", "writtenAgeS": max(0, int(now - _when(batch["writtenAt"]))),
            "failedCalls": _failed_calls(env, default_dir), "groups": groups}


def read_owner_batch_page(env, default_dir, now, cause, page):
    """One page (from 1) of one cause's cases: {state: 'ok', writtenAt, cause, page, pages, count, cases}; 'unknown-cause' when the batch has no such cause.
    A page past the end gives the last page, because the list shrinks while it is being read."""
    batch, bad = _load(env, default_dir, now)
    if bad:
        return bad
    group = next((g for g in batch["groups"] if g["cause"] == cause), None)
    if group is None:
        return {"state": "unknown-cause"}
    cases = group["cases"]
    pages = max(1, (len(cases) + PAGE_SIZE - 1) // PAGE_SIZE)
    page = min(max(1, page), pages)
    return {"state": "ok", "writtenAt": batch["writtenAt"], "cause": cause, "page": page, "pages": pages, "count": len(cases),
            "cases": cases[(page - 1) * PAGE_SIZE:page * PAGE_SIZE]}
