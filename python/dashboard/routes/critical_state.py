"""GET /api/critical, POST /api/critical, POST /api/critical/clear: the critical items list (up to five) and suggestions (feature critical-state, FF-21).

Owner, 2026-12-01 / list, 2026-12-19: up to five tasks or features can be critical at once; the list is a higher priority than premium and is a claim
order only (it does not switch lanes or override any other rule). Only the owner (setBy == "operator-ui", or the load-spike trigger for tasks) adds;
everyone else's POST is recorded as a suggestion and answered 409 with a reason.

GET answers {ok, critical: items[0] | null, items: list of up to five {type, id, setAt, setBy, project?}, suggestions: list of {type, id, setAt, setBy}}.
POST takes {"type": "task" | "feature", "id": "<task id or feature slug>", "by": "<who>" (optional)}: 200 with {ok: true, state} when the item was
added (or already listed, unchanged); 409 with {ok: false, refused: true, current, items, error} when the list is full (the error names every listed
item so the page shows what to clear); 409 with {ok: false, refused: true, suggested: true, error} when the caller is not the owner (the item is
recorded as a suggestion); 400 for an unusable body.
POST /api/critical/clear with {"id": "<task id or feature slug>"} removes that one item and answers {ok: true, cleared: the removed item}. An id removes that one item; {"all": true} with no id removes every item. Any other body is 400 and the runner is not run.
An id that is not on the list is still ok with cleared null.

The rules live in src/critical-state.js only: every route runs `node src/critical-state.js <command>`, so the two languages cannot drift. Lanes read
the list at their claim tick; nothing here polls or keeps a timer, and nothing here switches a lane on or changes what a lane may claim.
"""
import json
import logging
import os
import re
import subprocess
from pathlib import Path

from flask import Blueprint, jsonify, request

critical_state_bp = Blueprint("critical-state-bp", __name__)
logger = logging.getLogger(__name__)
NO_TARGET = 'clear needs "id" in the body, or "all": true to clear every item'

CRITICAL_JS = Path(__file__).resolve().parent.parent.parent.parent / "src" / "critical-state.js"
TYPES = {"task": "set-task", "feature": "set-feature"}
# The same shape the JS side accepts (src/critical-state.js ID_RE). A leading dash is refused: the CLI would read it as a flag and clear every item.
ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{1,299}")


def _run_node(*args):
    return subprocess.run(["node", str(CRITICAL_JS), *args], capture_output=True, text=True, env=os.environ.copy())


def _answer(run, *args):
    """(the command's JSON object or None, its exit code or None, error text). Never raises."""
    try:
        done = (run or _run_node)(*args)
    except Exception as exc:  # noqa: BLE001 - node missing or failed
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
    """(payload, http status) for a POST body.

    Adds one item to the critical list (up to five). Returns 200 on success,
    409 when the list is full or the caller is not the owner, 400 for an
    unusable body. The payload carries the full list when refused so the page
    can show what to clear.
    """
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


def clear(ident, run=None, by=None):
    """Remove the item with this id from the list, or every item when ident is None.

    The JS side answers {ok, cleared} where cleared is the removed item or null
    (for an id not on the list). Returns (payload, 200) on success, (payload,
    500) when the JS command fails or answers unexpectedly.
    """
    args = ["clear"] + ([ident] if ident else []) + (["--by", by] if by else [])
    data, code, err = _answer(run, *args)
    if data is None or code != 0 or data.get("ok") is not True:
        return {"ok": False, "error": err or "clear failed"}, 500
    return data, 200


def replace_critical_entry(old_id: str, new_id: str) -> bool:
    """Move the critical slot from ``old_id`` to ``new_id``.

    Reads the current critical list, applies ``move_critical_slot`` from the
    archive_replacement helper (which renames the old entry's id to the new
    id, keeping its ``setBy`` and ``setAt``, or drops the old entry if
    ``new_id`` is already on the list), and writes the result through the
    existing critical-list writer (clear all, then re-add each item).

    Returns ``True`` on success. Raises on write failure so the caller (the
    archive route) can refuse the archive.

    An ``old_id`` not on the list and a ``new_id`` already on the list are
    normal results and not failures: they return ``True`` without raising.
    """
    # 1. Read the current list.
    payload, _code = status()
    if not payload.get("ok"):
        # Status failed: cannot read the list, cannot proceed.
        raise RuntimeError(payload.get("error") or "status failed")
    items = payload.get("items")
    if not isinstance(items, list):
        raise RuntimeError("critical list has no items array")

    # 2. Apply the slot move.
    from archive_replacement import move_critical_slot  # noqa: E402 - lazy to avoid top-level cycle risk
    new_items, changed = move_critical_slot(items, old_id, new_id)
    if not changed:
        # old_id was not on the list: nothing to do, but this is not an error.
        return True

    # 3. Write the updated list through the existing writer.
    #    The writer only handles one item at a time, so clear first, then add
    #    each item from the new list.
    clear_payload, clear_code = clear(None)
    if clear_code != 200:
        raise RuntimeError(clear_payload.get("error") or "clear failed")

    for entry in new_items:
        entry_type = entry.get("type")
        entry_id = entry.get("id")
        entry_by = entry.get("setBy")
        if not entry_type or not isinstance(entry_id, str) or not entry_id.strip():
            continue
        args = [f"set-{entry_type}", entry_id.strip()]
        if isinstance(entry_by, str) and entry_by.strip():
            args += ["--by", entry_by.strip()[:80]]
        add_payload, add_code = _answer(None, *args)
        if add_payload is None or add_code != 0:
            raise RuntimeError(
                add_payload.get("error") if isinstance(add_payload, dict) else (
                    f"set-{entry_type} failed for {entry_id}"
                )
            )
    return True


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
    if not isinstance(body, dict):
        body = {}
    ident = body.get("id")
    ident = ident.strip() if isinstance(ident, str) else ""
    by = body.get("by")
    by = by.strip()[:80] if isinstance(by, str) and by.strip() else None
    if ident:
        if not ID_RE.fullmatch(ident):
            return jsonify({"ok": False, "error": "id is needed: a task id or a feature slug"}), 400
        mode, target = "id", ident
    elif body.get("all") is True:
        mode, target = "all", None
    else:
        return jsonify({"ok": False, "error": NO_TARGET}), 400
    payload, code = clear(target, by=by)
    logger.info("critical clear mode=%s target=%s by=%s result=%s", mode, target or "all", by or "unset", "ok" if code == 200 else "error")
    return jsonify(payload), code
