from flask import Blueprint, current_app, jsonify, request, send_from_directory

import json
import subprocess

# app.py helpers (SRC_DIR, get_pipeline_dir, logger) are imported lazily inside the view, same circular-import pattern as routes/benchmark.py.

capability_bp = Blueprint("capability-bp", __name__)


@capability_bp.route("/api/capability")
def api_capability():
    """Per-(source, model) task-fit scorecard folded from the attempt ledger (src/capability-ledger.js; design note
    docs/design-notes/capability-routing-and-benchmarking.md). Read-only; the fold itself lives in node so the dashboard and the CLI agree."""
    from app import SRC_DIR, get_pipeline_dir, logger
    pipeline_dir = get_pipeline_dir()
    if not pipeline_dir:
        return jsonify([])
    try:
        days = max(1, min(90, int(request.args.get("days", 14))))
    except ValueError:
        days = 14
    try:
        result = subprocess.run(
            ["node", str(SRC_DIR / "capability-ledger.js"), str(days), "--json"],
            capture_output=True, text=True, timeout=15, env={**__import__("os").environ, "AGENT_MANAGER_PIPELINE_DIR": str(pipeline_dir)},
        )
        if result.returncode != 0:
            logger.warning("capability scorecard exited %d: %s", result.returncode, result.stderr[:300])
            return jsonify([])
        return jsonify(json.loads(result.stdout))
    except (subprocess.TimeoutExpired, json.JSONDecodeError, OSError) as exc:
        logger.warning("capability scorecard failed: %s", exc)
        return jsonify([])


@capability_bp.route("/api/atomizer/attempts")
def api_atomizer_attempts():
    """Every task-atomizer attempt per stage (rung, result, reasoning) plus what could not be read, folded by src/atomizer-attempts.js from the atomizer's ledger and
    case store. Optional ?stage=<loop>/<stage>. Read-only. Unlike the scorecard above it does NOT fail soft: a failure answers 502, so it never looks like "no attempts"."""
    from app import SRC_DIR, logger
    command = ["node", str(SRC_DIR / "atomizer-attempts.js")]
    stage = request.args.get("stage")
    if stage:
        command += ["--stage", stage]
    try:
        result = subprocess.run(command, capture_output=True, text=True, timeout=15)
        if result.returncode == 0:
            return jsonify(json.loads(result.stdout))
        error = result.stderr.strip()[:300] or f"exit code {result.returncode}"
    except (OSError, ValueError, subprocess.TimeoutExpired) as exc:
        error = str(exc)[:300]
    logger.warning("atomizer attempts failed: %s", error)
    return jsonify({"error": error}), 502


@capability_bp.route("/atomizer")
def atomizer_page():
    return send_from_directory(current_app.static_folder, "atomizer.html")
