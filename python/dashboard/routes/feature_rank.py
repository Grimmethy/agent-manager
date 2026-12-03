"""GET and POST /api/feature-rank: the owner's Feature Forge ranking, as the pipeline sees it (feature pipeline-claims-tasks-by-feature-rank, FF-1/1b).

POST takes the WHOLE ordering as JSON {slug: integer rank, ...}; it replaces the old map. Answers {ok: true, count, receivedAt}, or 400 with {ok: false, error} when the map is
refused (not an object, empty, a rank that is not an integer, too many entries); a refused push leaves the old file untouched. GET answers {ranks, meta, receivedAt, count, synced, reason} (meta: slug -> {repo?, done?}, {} when absent):
synced is false with reason missing, unreadable or empty when the map cannot be used.

The rules live in src/feature-rank.js only: both routes run `node src/feature-rank.js write|status` (the map goes in on stdin), so the two languages cannot drift. The Feature Forge
push is the only event that writes the map; nothing here polls or keeps a timer. Lanes read the file at claim time.
"""
import json
import os
import subprocess
from pathlib import Path

from flask import Blueprint, jsonify, request

feature_rank_bp = Blueprint("feature-rank-bp", __name__)

RANK_JS = Path(__file__).resolve().parent.parent.parent.parent / "src" / "feature-rank.js"
NODE_TIMEOUT_S = 15


def _run_node(command, stdin_text=None):
    return subprocess.run(["node", str(RANK_JS), command], input=stdin_text, capture_output=True, text=True, timeout=NODE_TIMEOUT_S, env=os.environ.copy())


def _last_json(text):
    for line in reversed((text or "").strip().splitlines()):
        try:
            data = json.loads(line)
        except ValueError:
            continue
        if isinstance(data, dict):
            return data
    return None


def push(body, run=None):
    """(payload, http status) for a POST body. Never raises."""
    if not isinstance(body, dict):
        return {"ok": False, "error": "feature-rank: the body must be a JSON object {slug: rank}"}, 400
    try:
        done = (run or _run_node)("write", json.dumps(body))
    except Exception as exc:  # noqa: BLE001 - node missing or timed out
        return {"ok": False, "error": ("feature-rank.js could not be run: %s" % exc)[:300]}, 500
    data = _last_json(done.stdout)
    if done.returncode == 0 and data and data.get("ok") is True:
        return {"ok": True, "count": data.get("count"), "receivedAt": data.get("receivedAt")}, 200
    if done.returncode == 1 and data and data.get("ok") is False:
        return {"ok": False, "error": str(data.get("error") or "the map was refused")[:300]}, 400
    return {"ok": False, "error": ((done.stderr or "").strip() or "feature-rank.js write failed")[:300]}, 500


def status(run=None):
    """The GET payload. Never raises; when node cannot be run the map counts as unreadable."""
    try:
        done = (run or _run_node)("status")
        data = _last_json(done.stdout) if done.returncode == 0 else None
    except Exception:  # noqa: BLE001
        data = None
    if not data or not isinstance(data.get("ranks"), dict):
        return {"ranks": {}, "meta": {}, "receivedAt": None, "count": 0, "synced": False, "reason": "unreadable"}
    meta = data["meta"] if isinstance(data.get("meta"), dict) else {}
    return {"ranks": data["ranks"], "meta": meta, "receivedAt": data.get("receivedAt"), "count": data.get("count") or 0, "synced": data.get("synced") is True, "reason": data.get("reason")}


@feature_rank_bp.route("/api/feature-rank", methods=["GET"])
def api_feature_rank_get():
    return jsonify(status())


@feature_rank_bp.route("/api/feature-rank", methods=["POST"])
def api_feature_rank_post():
    payload, code = push(request.get_json(silent=True))
    return jsonify(payload), code
