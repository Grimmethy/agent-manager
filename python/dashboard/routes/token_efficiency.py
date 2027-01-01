"""GET /api/token-efficiency?days=7: tokens per merged task, per lane and per day (feature cloud-lane-token-efficiency, FF-3).

Answers the JSON of `node src/token-efficiency.js --days N --json`: {ok, days, since, byLane: {lane: row}, byDay: {day: {lane: row}}, note}, where a row is
{calls, inputTokens, outputTokens, tasks, tasksMerged, inputMerged, inputNotMerged, inputOpen, inputUnknown, inputPerMergedTask}. The rules live in
src/token-efficiency.js only. Read-only: it opens model-stats.db read-only and writes nothing. It runs when asked; nothing here polls or keeps a timer.
The request never runs node itself. It answers from the stored report (token_efficiency_cache): with no stored report for the days value it
starts a refresh and answers 202 {ok: false, computing: true}; with a stored report it answers 200 with that report plus computedAt, ageS,
stale and refreshing, and starts a refresh when the queue signature has changed since the report was stored.
When the report cannot be made the answer is {ok: false, error} with status 200, never a 500, so a page can show the reason.
"""
import json
import os
import subprocess
import time
from pathlib import Path

from flask import Blueprint, jsonify, request

try:
    from . import token_efficiency_cache as cache
except ImportError:  # loaded as a top-level module
    import token_efficiency_cache as cache

token_efficiency_bp = Blueprint("token-efficiency-bp", __name__)

REPORT_JS = Path(__file__).resolve().parent.parent.parent.parent / "src" / "token-efficiency.js"
NODE_TIMEOUT_S = 30
DEFAULT_DAYS = 7
MAX_DAYS = 365


def _run_node(days):
    return subprocess.run(["node", "--no-warnings", str(REPORT_JS), "--days", str(days), "--json"], capture_output=True, text=True, timeout=NODE_TIMEOUT_S, env=os.environ.copy())


def parse_days(value):
    """A whole number of days from 1 to MAX_DAYS; anything else is DEFAULT_DAYS."""
    try:
        n = int(str(value).strip())
    except (TypeError, ValueError):
        return DEFAULT_DAYS
    return min(n, MAX_DAYS) if n >= 1 else DEFAULT_DAYS


def read_report(days, run=None):
    """The report as a dict. Never raises: a failure is {ok: False, error}. `run` defaults to _run_node, looked up at call time."""
    try:
        done = (run or _run_node)(parse_days(days))
        for line in reversed((done.stdout or "").strip().splitlines()):
            try:
                data = json.loads(line)
            except ValueError:
                continue
            if isinstance(data, dict) and isinstance(data.get("ok"), bool):
                return data
        return {"ok": False, "error": ((done.stderr or "").strip() or "token-efficiency.js answered nothing usable")[:300]}
    except Exception as exc:  # noqa: BLE001 - node missing, timed out
        return {"ok": False, "error": str(exc)[:300]}


@token_efficiency_bp.route("/api/token-efficiency", methods=["GET"])
def api_token_efficiency():
    days = parse_days(request.args.get("days"))
    sig = cache.queue_signature()
    entry = cache.get_entry(days)
    if entry is None:
        cache.start_refresh(days, sig, lambda: read_report(days))
        return jsonify({"ok": False, "computing": True}), 202
    stale = entry["signature"] != sig
    if stale:
        cache.start_refresh(days, sig, lambda: read_report(days))
    body = dict(entry["report"])
    body.update(
        computedAt=entry["computedAt"],
        ageS=round(time.time() - entry["computedAt"], 1),
        stale=stale,
        refreshing=cache.in_flight(days),
    )
    return jsonify(body)
