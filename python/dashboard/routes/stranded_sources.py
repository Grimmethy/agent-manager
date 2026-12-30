"""Stranded task sources: GET /api/lanes/stranded-sources serves the rows printed by scripts/stranded-sources.js.

Python does not compute the rows (the lane rule lives in src/lanes.js; src/stranded-sources.js reads it). The CLI reads every pool project's
queue/pending/ and the tail of the pipeline history, which took about 40 s under heavy disk load on 2026-12-07, so one answer is kept for
_CACHE_S and the Workers tab asks for it in the background (static/js/stranded-sources-banner.js).
"""
import json
import os
import subprocess
import threading
import time

from flask import Blueprint, jsonify

stranded_sources_bp = Blueprint("stranded-sources-bp", __name__)

_REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
_CLI = os.path.join(_REPO_ROOT, "scripts", "stranded-sources.js")
_TIMEOUT_S = 120
_CACHE_S = 300

_lock = threading.Lock()
_cache = {"at": 0.0, "rows": None}


def _run_cli():
    return subprocess.run(["node", _CLI], capture_output=True, text=True, timeout=_TIMEOUT_S, check=False)


def _load():
    """Returns (rows, error)."""
    try:
        proc = _run_cli()
    except (OSError, subprocess.TimeoutExpired) as exc:
        return None, str(exc)
    if proc.returncode != 0:
        return None, (proc.stderr or proc.stdout).strip() or f"stranded sources CLI exited {proc.returncode}"
    try:
        rows = json.loads(proc.stdout)
    except ValueError as exc:
        return None, f"stranded sources CLI printed bad JSON: {exc}"
    if not isinstance(rows, list):
        return None, "stranded sources CLI did not print a list"
    return rows, None


@stranded_sources_bp.route("/api/lanes/stranded-sources")
def stranded_sources_rows():
    # One CLI run at a time; a request that arrives while one runs waits for it and gets its answer.
    with _lock:
        if _cache["rows"] is not None and time.time() - _cache["at"] < _CACHE_S:
            return jsonify({"rows": _cache["rows"], "checkedAt": _cache["at"]}), 200
        rows, error = _load()
        if error is not None:
            return jsonify({"error": error}), 502
        _cache["rows"], _cache["at"] = rows, time.time()
        return jsonify({"rows": rows, "checkedAt": _cache["at"]}), 200
