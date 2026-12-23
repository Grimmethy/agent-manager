"""GET /api/workers/unlaunched: the unlaunched-trigger detector's report (src/unlaunched-workers.js --json).

Read-only. The CLI's JSON is returned unchanged. If the CLI cannot run, exits non-zero, or prints no JSON,
the answer is HTTP 200 with {"error": ...} so the page can show the failure without meeting a 5xx.
"""
import json
import subprocess
from pathlib import Path

from flask import Blueprint, jsonify

unlaunched_workers_bp = Blueprint("unlaunched-workers-bp", __name__)

# python/dashboard/routes/ -> repo root -> src/. Derived from this file's location so importing this module never imports app.py.
SRC_DIR = Path(__file__).resolve().parents[3] / "src"


@unlaunched_workers_bp.route("/api/workers/unlaunched")
def api_workers_unlaunched():
    def failed(why):
        return jsonify({"error": why})

    try:
        out = subprocess.run(["node", str(SRC_DIR / "unlaunched-workers.js"), "--json"], capture_output=True, text=True)
    except OSError as exc:
        return failed(f"{type(exc).__name__}: {exc}"[:200])
    if out.returncode != 0:
        return failed(f"the detector exited {out.returncode}: {(out.stderr or out.stdout).strip()[:200]}")
    try:
        body = json.loads(out.stdout)
    except json.JSONDecodeError:
        return failed("the detector printed no JSON")
    return jsonify(body)
