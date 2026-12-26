"""CEO rules on the Concerns page: the learned rules, their drafts and unresolved remarks, and Undo.

Python never reads or writes a rule record. bin/ceo-rules.js in the agent-manager-pipeline-ops
checkout is the only owner: `list` prints {rules, drafts, unresolved}; `off <id>` switches one
rule off and prints {ok, rule} or {ok: false, error} with exit 1.

The checkout is AGENT_MANAGER_PIPELINE_OPS_DIR when set, else the registered project of that name (projects.json).
Arguments go to node as a list (shell=False); a rule id reaches the command only if it is hex.
"""
import json
import os
import re
import subprocess
from pathlib import Path

from flask import Blueprint, abort, jsonify, request

ceo_rules_bp = Blueprint("ceo-rules-bp", __name__)

_REPO_NAME = "agent-manager-pipeline-ops"
_TIMEOUT_S = 25
_ID_RE = re.compile(r"[0-9a-f]+")


def _checkout():
    override = (os.environ.get("AGENT_MANAGER_PIPELINE_OPS_DIR") or "").strip()
    if override:
        return Path(override)
    from app import read_project_registry  # lazy: app imports this module
    for entry in read_project_registry():
        root = str(entry.get("repoRoot") or "")
        if root and os.path.basename(os.path.realpath(root)) == _REPO_NAME:
            return Path(root)
    abort(502, description=f"{_REPO_NAME} is not a registered project")


def _run(*args):
    """Run bin/ceo-rules.js with args. Returns (exit code, parsed stdout or None, last stderr line)."""
    cli = _checkout() / "bin" / "ceo-rules.js"
    try:
        done = subprocess.run(
            ["node", str(cli), *args], capture_output=True, text=True,
            timeout=_TIMEOUT_S, shell=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        abort(502, description=f"the CEO rules command did not run: {exc}")
    lines = (done.stderr or "").strip().splitlines()
    last = lines[-1] if lines else ""
    try:
        parsed = json.loads(done.stdout)
    except ValueError:
        parsed = None
    return done.returncode, parsed, last


@ceo_rules_bp.errorhandler(400)
@ceo_rules_bp.errorhandler(502)
def _json_error(error):
    return jsonify({"error": error.description}), error.code


@ceo_rules_bp.route("/api/ceo-rules", methods=["GET"])
def ceo_rules_list():
    code, parsed, last = _run("list")
    if code != 0 or not isinstance(parsed, dict):
        abort(502, description=last or "the CEO rules list printed no JSON")
    return jsonify(parsed)


@ceo_rules_bp.route("/api/ceo-rules/<path:rule_id>/off", methods=["POST"])
def ceo_rules_off(rule_id):
    if not _ID_RE.fullmatch(rule_id):
        abort(400, description="rule id must be lowercase hex")
    code, parsed, last = _run("off", rule_id)
    if isinstance(parsed, dict) and parsed.get("ok") is True and code == 0:
        return jsonify(parsed)
    if isinstance(parsed, dict) and parsed.get("error"):
        abort(502, description=str(parsed["error"]))
    abort(502, description=last or "the CEO rule switch-off printed no JSON")
