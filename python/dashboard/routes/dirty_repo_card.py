"""Dirty-repo card: repos with an apply hold, with Stash, Commit and Requeue blocked buttons (no Discard, no typing).

Python reads no hold file and runs no git. src/dirty-repo-card.js owns both: it lists the held repos, looks a posted repoId
up in that list (an unknown id is refused, so no path from the request is ever used) and runs the action. The script is
started with a fixed argument list and the request goes to it as JSON on stdin. A POST must carry the
X-Requested-With header and a JSON body, which a cross-site form cannot send; non-loopback callers are also held by the
app-wide lan_mutation_gate.
"""
import json
import subprocess
from pathlib import Path

from flask import Blueprint, jsonify, render_template, request

dirty_repo_card_bp = Blueprint("dirty-repo-card-bp", __name__)

_PACKAGE_ROOT = Path(__file__).resolve().parents[3]
_CLI = _PACKAGE_ROOT / "src" / "dirty-repo-card.js"
_TIMEOUT_S = 60
_ACTIONS = ("stash", "commit", "requeue")
CSRF_HEADER = "X-Requested-With"
CSRF_VALUE = "dirty-repo-card"


def _run(command, payload=None):
    """The one JSON object the script answered; a script that did not answer is said the same way."""
    proc = None
    try:
        proc = subprocess.Popen(
            ["node", str(_CLI), command], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, cwd=str(_PACKAGE_ROOT), shell=False,
        )
        out, _err = proc.communicate(json.dumps(payload or {}), timeout=_TIMEOUT_S)
        data = json.loads(out.strip().splitlines()[-1])
    except (OSError, subprocess.SubprocessError, ValueError, IndexError) as exc:
        if proc is not None and proc.poll() is None:
            proc.kill()
        return {"ok": False, "error": ("the dirty-repo script did not answer: %s" % exc)[:300]}
    return data if isinstance(data, dict) else {"ok": False, "error": "the dirty-repo script answered no object"}


@dirty_repo_card_bp.route("/dirty-repos-card")
def dirty_repo_card_page():
    return render_template("dirty_repo_card.html")


@dirty_repo_card_bp.route("/api/dirty-repos")
def dirty_repo_list():
    data = _run("list")
    return jsonify(data), 200 if data.get("ok") is True else 500


@dirty_repo_card_bp.route("/api/dirty-repos/<action>", methods=["POST"])
def dirty_repo_action(action):
    if action not in _ACTIONS:
        return jsonify({"ok": False, "error": "unknown action"}), 404
    if request.headers.get(CSRF_HEADER) != CSRF_VALUE:
        return jsonify({"ok": False, "error": "missing %s header" % CSRF_HEADER}), 403
    body = request.get_json(silent=True)
    if not isinstance(body, dict) or not isinstance(body.get("repoId"), str) or not body["repoId"]:
        return jsonify({"ok": False, "error": "expected {repoId}"}), 400
    data = _run(action, {"repoId": body["repoId"]})
    if data.get("notFound"):
        return jsonify({"ok": False, "error": "unknown repo"}), 404
    return jsonify(data), 200 if data.get("ok") is True else 409
