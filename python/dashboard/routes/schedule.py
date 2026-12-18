"""Schedule tab: a read-only view of schedule.json and its run ledger.

Python reads none of the files itself: src/schedule-view.js is the one reader, so the page shows what the scheduler and its watchdog mean.
The registry is Agent Manager's own, whatever project is active. Nothing here writes, runs or pauses a job.
"""
import json
import subprocess
from pathlib import Path

from flask import Blueprint, jsonify, render_template

schedule_bp = Blueprint("schedule-bp", __name__)

_PACKAGE_ROOT = Path(__file__).resolve().parents[3]
_CLI = _PACKAGE_ROOT / "src" / "schedule-view.js"
_TIMEOUT_S = 25


@schedule_bp.route("/schedule")
def schedule_page():
    return render_template("schedule.html")


@schedule_bp.route("/api/schedule", methods=["GET"])
def schedule_view():
    try:
        done = subprocess.run(["node", str(_CLI)], capture_output=True, text=True, timeout=_TIMEOUT_S,
                              cwd=str(_PACKAGE_ROOT), shell=False)
        if done.returncode == 0:
            return jsonify(json.loads(done.stdout))
        lines = (done.stderr or "").strip().splitlines()
        message = lines[-1] if lines else f"the schedule view command exited {done.returncode}"
    except (OSError, subprocess.TimeoutExpired, ValueError) as exc:
        message = f"the schedule view command failed: {exc}"
    return jsonify({"error": message}), 500
