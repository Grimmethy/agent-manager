"""Lane idle meter: GET /api/lanes/idle serves the rows printed by scripts/lane-idle-meter.js.

Python does not compute the meter. The Node CLI is the only reader; this route runs it once per request.
"""
import json
import os
import subprocess

from flask import Blueprint, jsonify, request

lane_idle_bp = Blueprint("lane-idle-bp", __name__)

_REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
_CLI = os.path.join(_REPO_ROOT, "scripts", "lane-idle-meter.js")
_TIMEOUT_S = 25


def _run_cli(args):
    return subprocess.run(
        ["node", _CLI, *args],
        capture_output=True,
        text=True,
        timeout=_TIMEOUT_S,
        check=False,
    )


def _load(days):
    """Returns (rows, error). days=None lets the CLI use its own default."""
    args = ["--days", days] if days is not None else []
    try:
        proc = _run_cli(args)
    except (OSError, subprocess.TimeoutExpired) as exc:
        return None, str(exc)
    if proc.returncode != 0:
        return None, (proc.stderr or proc.stdout).strip() or f"lane idle CLI exited {proc.returncode}"
    try:
        return json.loads(proc.stdout), None
    except ValueError as exc:
        return None, f"lane idle CLI printed bad JSON: {exc}"


@lane_idle_bp.route("/api/lanes/idle")
def lane_idle_rows():
    days = request.args.get("days")
    rows, error = _load(days)
    if error is not None:
        return jsonify({"error": error}), 502
    return jsonify(rows), 200
