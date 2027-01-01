"""Wiki links card (Feature Forge 'WikiLinks callers in agent-manager' FF-4): one card, one column at 375 px.

Python reads no record and no batch. src/wikilink-card.js runs the wikilink command, which owns both, so the card, a terminal
and a worker see the same thing. A refused Approve or Change is answered with the command's own words.
"""
import json
import subprocess
from pathlib import Path

from flask import Blueprint, jsonify, render_template, request

from wiki_page_render import page_html

wikilink_card_bp = Blueprint("wikilink-card-bp", __name__)

_PACKAGE_ROOT = Path(__file__).resolve().parents[3]
_CLI = _PACKAGE_ROOT / "src" / "wikilink-card.js"
_PAGE_CLI = _PACKAGE_ROOT / "src" / "wiki-index" / "page-view.js"
_TIMEOUT_S = 25  # as routes/concerns.py


def _run(command, stdin_text=None):
    """The one JSON object the script answered; a script that did not answer is said the same way."""
    try:
        done = subprocess.run(
            ["node", str(_CLI), command], input=stdin_text, capture_output=True, text=True,
            timeout=_TIMEOUT_S, cwd=str(_PACKAGE_ROOT), shell=False,
        )
        data = json.loads(done.stdout.strip().splitlines()[-1])
    except (OSError, subprocess.TimeoutExpired, ValueError, IndexError) as exc:
        return {"ok": False, "detail": ("the wikilink card script did not answer: %s" % exc)[:300]}
    return data if isinstance(data, dict) else {"ok": False, "detail": "the wikilink card script answered no object"}


@wikilink_card_bp.route("/wikilink-card")
def wikilink_card_page():
    return render_template("wikilink_card.html")


@wikilink_card_bp.route("/api/wikilink-card")
def wikilink_card_data():
    data = _run("card")
    return jsonify(data), 200 if data.get("ok") is True else 500


@wikilink_card_bp.route("/api/wikilink-card/batch", methods=["POST"])
def wikilink_card_batch():
    body = request.get_json(silent=True)
    if not isinstance(body, dict) or body.get("action") not in ("approve", "change") or not isinstance(body.get("id"), str):
        return jsonify({"ok": False, "detail": "expected {id, action: approve or change}"}), 400
    data = _run("answer", json.dumps({"id": body["id"], "action": body["action"], "note": body.get("note")}))
    return jsonify(data), 200 if data.get("ok") is True else 409


@wikilink_card_bp.route("/wiki-page")
def wiki_page():
    """One page of the machine index; a folder page is written again first when its folder changed. ?machine= opens another configured machine's page."""
    try:
        done = subprocess.run(
            ["node", str(_PAGE_CLI), request.args.get("name", ""), request.args.get("machine", "")], capture_output=True, text=True,
            timeout=_TIMEOUT_S, cwd=str(_PACKAGE_ROOT), shell=False,
        )
        answer = json.loads(done.stdout.strip().splitlines()[-1])
    except (OSError, subprocess.TimeoutExpired, ValueError, IndexError) as exc:
        return page_html({"ok": False, "detail": ("the page script did not answer: %s" % exc)[:300]}), 500
    return page_html(answer), 200 if answer.get("ok") is True else 404
