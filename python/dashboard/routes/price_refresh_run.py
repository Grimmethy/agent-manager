"""POST /api/price-refresh/run-now: the owner's "Run now" action for the refresh maintenance card.

This route is the Python-side trigger for a single price-refresh run. It never fires on GET
or on page load -- the only entry point is a deliberate POST from the Workers tab UI.

How Python reaches Node:
    The repo's established bridge is `_run_node`, a thin wrapper around `subprocess.run` that
    spawns `node <absolute-path-to-js-file> <args>`, captures stdout/stderr, and returns the
    exit code. The JS file path is resolved from `Path(__file__)` walking up to the repo root
    (the same pattern used by cloud_dial.py, pause.py, instances.py, and every other route
    that talks to Node). The path resolves to `src/maintenance/run-now.js`, which in turn
    requires `src/price-refresh/index.js` and calls `startPriceRefresh()`.

    No polling, no keep-alive, no HTTP loopback: the event is the HTTP POST itself. The Node
    process runs to completion (one refresh cycle) and exits; Python reads the JSON on stdout.
"""
import json
import os
import subprocess
from pathlib import Path

from flask import Blueprint, abort, jsonify

price_refresh_run_bp = Blueprint("price-refresh-run-bp", __name__)

RUN_NOW_JS = Path(__file__).resolve().parent.parent.parent.parent / "src" / "maintenance" / "run-now.js"
NODE_TIMEOUT_S = 30


def _run_node(*args):
    """Spawn `node src/maintenance/run-now.js <args>` and return the CompletedProcess.

    The bridge is the repo's standard Python→Node path: resolve the JS file relative to
    this module's location (4 parents up lands at the repo root), then exec `node` with
    the absolute path. Timeout is generous (30s) because a refresh can visit many items.
    """
    return subprocess.run(
        ["node", str(RUN_NOW_JS), *args],
        capture_output=True,
        text=True,
        timeout=NODE_TIMEOUT_S,
        env=os.environ.copy(),
    )


@price_refresh_run_bp.route("/api/price-refresh/run-now", methods=["POST"])
def api_price_refresh_run_now():
    """Start one price-refresh run. Owner-only maintenance action. See module header."""
    try:
        done = _run_node()
    except Exception as exc:  # noqa: BLE001 - node missing, timed out
        abort(500, description=f"could not run the refresh handler: {str(exc)[:200]}")
    if done.returncode != 0:
        abort(500, description=(done.stderr or "the refresh handler failed").strip()[:200])
    try:
        body = json.loads(done.stdout)
    except (json.JSONDecodeError, TypeError):
        abort(500, description="the refresh handler returned non-JSON output")
    if not isinstance(body, dict) or "started" not in body:
        abort(500, description="the refresh handler returned an unexpected payload")
    return jsonify(body)
