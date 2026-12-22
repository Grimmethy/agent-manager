"""GET /api/critical, POST /api/critical, POST /api/critical/clear: the one critical task or feature (feature critical-state, FF-3).

Owner, 2026-12-01: only one task or feature can be critical at a time; it is a higher priority than premium and cannot be queued in sequence.

GET answers {ok, critical: null | {type, id, setAt, setBy}}.
POST takes {"type": "task" | "feature", "id": "<task id or feature slug>", "by": "<who>" (optional)}: 200 with {ok: true, state} when the slot was
free (or already held that same thing); 409 with {ok: false, refused: true, current, error} when another task or feature holds it (the error names
it: the page shows that text where the person clicked); 400 for a body that is not usable.
POST /api/critical/clear empties the slot and answers {ok: true, cleared: the old slot or null}.

The rules live in src/critical-state.js only: every route runs `node src/critical-state.js <command>`, so the two languages cannot drift. Lanes read
the slot at their claim tick; nothing here polls or keeps a timer, and nothing here switches a lane on or changes what a lane may claim.
"""
import json
import os
import re
import subprocess
from pathlib import Path

from flask import Blueprint, jsonify, request

critical_state_bp = Blueprint("critical-state-bp", __name__)

CRITICAL_JS = Path(__file__).resolve().parent.parent.parent.parent / "src" / "critical-state.js"
NODE_TIMEOUT_S = 15
TYPES = {"task": "set-task", "feature": "set-feature"}
# The same shape the JS side accepts (src/critical-state.js ID_RE). A leading dash is refused: the CLI would read it as a flag and clear every item.
ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{1,299}")


def _run_node(*args):
    return subprocess.run(["node", str(CRITICAL_JS), *args], capture_output=True, text=True, timeout=NODE_TIMEOUT_S, env=os.environ.copy())


def _answer(run, *args):
    """(the command's JSON object or None, its exit code or None, error text). Never raises."""
    try:
        done = (run or _run_node)(*args)
    except Exception as exc:  # noqa: BLE001 - node missing or timed out
        return None, None, str(exc)[:200]
    for line in reversed((done.stdout or "").strip().splitlines()):
        try:
            data = json.loads(line)
        except ValueError:
            continue
        if isinstance(data, dict):
            return data, done.returncode, ""
    return None, done.returncode, ((done.stderr or "").strip() or "critical-state.js answered nothing usable")[:200]


def status(run=None):
    data, code, err = _answer(run, "status")
    if data is None or code != 0:
        return {"ok": False, "error": err or (data or {}).get("error") or "status failed"}, 500
    items = data.get("items")
    suggestions = data.get("suggestions")
    return {
        "ok": data.get("ok", True) is True,
        "critical": data.get("critical"),
        "items": items if isinstance(items, list) else [],
        "suggestions": suggestions if isinstance(suggestions, list) else [],
    }, 200


def set_critical(body, run=None):
    """(payload, http status) for a POST body."""
    if not isinstance(body, dict) or body.get("type") not in TYPES:
        return {"ok": False, "error": 'type must be "task" or "feature"'}, 400
    ident = body.get("id")
    if not isinstance(ident, str) or not ident.strip():
        return {"ok": False, "error": "id is needed: a task id or a feature slug"}, 400
    args = [TYPES[body["type"]], ident.strip()]
    by = body.get("by")
    if isinstance(by, str) and by.strip():
        args += ["--by", by.strip()[:80]]
    data, code, err = _answer(run, *args)
    if data is None:
        return {"ok": False, "error": err}, 500
    if data.get("ok") is True and code == 0:
        return data, 200
    if data.get("refused") is True:
        return data, 409
    return {"ok": False, "error": str(data.get("error") or err or "not set")}, 400


def clear(ident, run=None):
    """Empty the item with this id (the JS side answers {ok, cleared}; an unknown id is ok with cleared null)."""
    data, code, err = _answer(run, "clear", ident)
    if data is None or code != 0 or data.get("ok") is not True:
        return {"ok": False, "error": err or "clear failed"}, 500
    return data, 200


@critical_state_bp.route("/api/critical", methods=["GET"])
def api_critical_get():
    payload, code = status()
    return jsonify(payload), code


@critical_state_bp.route("/api/critical", methods=["POST"])
def api_critical_set():
    payload, code = set_critical(request.get_json(silent=True))
    return jsonify(payload), code


@critical_state_bp.route("/api/critical/clear", methods=["POST"])
def api_critical_clear():
    body = request.get_json(silent=True)
    ident = body.get("id") if isinstance(body, dict) else None
    ident = ident.strip() if isinstance(ident, str) else ""
    if not ID_RE.fullmatch(ident):
        return jsonify({"ok": False, "error": "id is needed: a task id or a feature slug"}), 400
    payload, code = clear(ident)
    return jsonify(payload), code
