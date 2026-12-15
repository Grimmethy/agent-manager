"""Concerns tab (Feature Forge 'CEO Concerns'): one view per role, usable by a person.

Python never reads or writes a concern record. src/concern.js is the only owner of a concern's
state, so the CEO worker and a person at this page follow the same rules. Concerns live in
Agent Manager's own queue, whatever project is active (AGENT_MANAGER_CONCERNS_DIR overrides it).
"""
import json
import os
import subprocess
from pathlib import Path

from flask import Blueprint, abort, jsonify, render_template, request

concerns_bp = Blueprint("concerns-bp", __name__)

_PACKAGE_ROOT = Path(__file__).resolve().parents[3]
_CLI = _PACKAGE_ROOT / "src" / "concern.js"
_TIMEOUT_S = 25


def _run(*args):
    env = dict(os.environ)
    env["AGENT_MANAGER_PIPELINE_DIR"] = os.environ.get("AGENT_MANAGER_CONCERNS_DIR") or str(_PACKAGE_ROOT)
    try:
        done = subprocess.run(
            ["node", str(_CLI), *args], capture_output=True, text=True,
            timeout=_TIMEOUT_S, cwd=str(_PACKAGE_ROOT), env=env, shell=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        abort(500, description="the concern command did not finish")
    if done.returncode != 0:
        lines = (done.stderr or "").strip().splitlines()
        message = lines[-1] if lines else "the concern command failed"
        abort(400 if message.startswith("concern:") else 500, description=message)
    return json.loads(done.stdout)


def _body():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        abort(400, description="expected a JSON object")
    return data


@concerns_bp.errorhandler(400)
@concerns_bp.errorhandler(500)
def _json_error(error):
    return jsonify({"error": error.description}), error.code


@concerns_bp.route("/concerns")
def concerns_page():
    return render_template("concerns.html")


@concerns_bp.route("/api/concerns", methods=["GET"])
def concerns_list():
    return jsonify({"roles": _run("roles"), "concerns": _run("list")})


@concerns_bp.route("/api/concerns", methods=["POST"])
def concerns_file():
    data = _body()
    record = _run("file", json.dumps({
        "title": data.get("title"),
        "body": data.get("body"),
        "premium": data.get("premium") is True,
        "by": "concerns-page",
    }))
    return jsonify({"id": record["id"]}), 201


@concerns_bp.route("/api/concerns/<concern_id>/act", methods=["POST"])
def concerns_act(concern_id):
    data = _body()
    record = _run("act", json.dumps({"id": concern_id, "decision": data, "by": "person"}))
    return jsonify({"id": record["id"], "state": record["concern"]["state"], "role": record["concern"]["role"]})
