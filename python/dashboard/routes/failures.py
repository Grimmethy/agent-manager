"""Failures tab: one row per failure cause, from the FF-1 reader (src/lib/failure-reader.js).

Python never touches the marks file. The Node CLI (src/lib/failures-cli.js) is the only
reader and the only writer of the resolved marks.

The GET /failures route serves a JSON cache (failures-cache.json) that the CLI writes
in --refresh mode. The cache is refreshed in the background via Popen; concurrent
requests coordinate with an O_CREAT|O_EXCL lock file (failures-cache.lock).
"""
import json
import os
import subprocess
from datetime import datetime, timedelta, timezone
from subprocess import DEVNULL, Popen

from flask import Blueprint, jsonify, redirect, render_template, request, url_for

failures_bp = Blueprint("failures-bp", __name__)

_REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
_CLI = os.path.join(_REPO_ROOT, "src", "lib", "failures-cli.js")
_TIMEOUT_S = 25
_TREND_DAYS = 7

_CACHE_DIR = os.path.join(os.path.expanduser("~"), ".local", "state", "agent-manager")
_CACHE_FILE = os.path.join(_CACHE_DIR, "failures-cache.json")
_LOCK_FILE = os.path.join(_CACHE_DIR, "failures-cache.lock")

_FRESHNESS_S = 600
_LOCK_STALE_S = 1800


def _run_cli(args, stdin_text=None):
    return subprocess.run(
        ["node", _CLI, *args],
        input=stdin_text,
        capture_output=True,
        text=True,
        timeout=_TIMEOUT_S,
        check=False,
    )


def _load():
    """Returns (data, error). data is {rows, resolved} from the CLI read mode."""
    try:
        proc = _run_cli(["--days", str(_TREND_DAYS)])
    except (OSError, subprocess.TimeoutExpired) as exc:
        return None, str(exc)
    if proc.returncode != 0:
        return None, (proc.stderr or proc.stdout).strip() or f"failures CLI exited {proc.returncode}"
    try:
        return json.loads(proc.stdout), None
    except ValueError as exc:
        return None, f"failures CLI printed bad JSON: {exc}"


def _trend(row):
    """Last 7 UTC days ending today, oldest first. Missing days count as 0."""
    today = datetime.now(timezone.utc).date()
    per_day = row.get("perDay") or {}
    days = []
    for back in range(_TREND_DAYS - 1, -1, -1):
        key = (today - timedelta(days=back)).isoformat()
        count = (per_day.get(key) or {}).get("events", 0)
        days.append({"date": key, "count": count})
    peak = max([d["count"] for d in days] + [1])
    for d in days:
        d["pct"] = round(100 * d["count"] / peak)
    return days


def _acquire_lock():
    """Try to create the lock file with O_CREAT|O_EXCL.

    If the existing lock is stale (>1800 s), remove it once and retry.
    Returns True on success, False if another process holds a fresh lock.
    """
    try:
        fd = os.open(_LOCK_FILE, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
        os.close(fd)
        return True
    except FileExistsError:
        pass
    # Existing lock: check staleness
    try:
        mtime = os.path.getmtime(_LOCK_FILE)
        if (datetime.now(timezone.utc).timestamp() - mtime) > _LOCK_STALE_S:
            os.remove(_LOCK_FILE)
            # One retry: try again with O_CREAT|O_EXCL
            fd = os.open(_LOCK_FILE, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
            os.close(fd)
            return True
    except OSError:
        pass
    return False


def _remove_lock():
    """Best-effort removal of the lock file."""
    try:
        os.remove(_LOCK_FILE)
    except OSError:
        pass


def _read_cache():
    """Read the cache file if it exists and is fresh (<600 s old).

    Returns (data_dict, age_minutes) on success, or (None, None) if absent/stale.
    """
    try:
        mtime = os.path.getmtime(_CACHE_FILE)
        age = datetime.now(timezone.utc).timestamp() - mtime
        if age >= _FRESHNESS_S:
            return None, None
        with open(_CACHE_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data, round(age / 60)
    except (OSError, ValueError):
        return None, None


def _serve_from_cache():
    """Cache-first logic for GET /failures.

    Returns a (response_body, status_code) tuple. The body is a JSON dict with
    keys: status, rows, resolved, computedAt, ageMinutes, message.
    """
    # 1. Try the cache
    data, age_minutes = _read_cache()
    if data is not None:
        return (
            {
                "status": "ok",
                "rows": data.get("rows", []),
                "resolved": data.get("resolved"),
                "grillModels": data.get("grillModels") or [],
                "computedAt": data.get("computedAt"),
                "ageMinutes": age_minutes,
                "message": None,
            },
            200,
        )

    # 2. Cache missing or stale: try to acquire the lock
    if not _acquire_lock():
        # Another process is refreshing; return refreshing with no background spawn
        return (
            {
                "status": "refreshing",
                "rows": [],
                "resolved": None,
                "computedAt": None,
                "ageMinutes": None,
                "message": "Refresh in progress",
            },
            200,
        )

    # 3. Lock acquired: spawn the CLI in the background
    try:
        Popen(
            ["node", _CLI, "--refresh", "--days", str(_TREND_DAYS), "--lock", _LOCK_FILE],
            stdin=DEVNULL,
            stdout=DEVNULL,
            stderr=DEVNULL,
            start_new_session=True,
        )
    except OSError as exc:
        _remove_lock()
        return (
            {
                "status": "error",
                "rows": [],
                "resolved": None,
                "computedAt": None,
                "ageMinutes": None,
                "message": str(exc),
            },
            200,
        )

    return (
        {
            "status": "refreshing",
            "rows": [],
            "resolved": None,
            "computedAt": None,
            "ageMinutes": None,
            "message": "Refreshing in background",
        },
        200,
    )


@failures_bp.route("/failures")
def failures_page():
    """The Failures page (the dashboard's Failures tab shows it): the cached rows, each with its 7-day trend.

    ?group=grill-model shows the Feature Forge pieces grouped by the model that grilled their feature (FF-3) instead.
    """
    body, status = _serve_from_cache()
    rows = [dict(r, trend=_trend(r)) for r in (body.get("rows") or [])]
    return render_template(
        "failures.html",
        rows=rows,
        resolved=body.get("resolved") or {},
        days=_TREND_DAYS,
        group=request.args.get("group", ""),
        grillModels=body.get("grillModels") or [],
        status=body.get("status"),
        ageMinutes=body.get("ageMinutes"),
        message=body.get("message"),
    ), status


@failures_bp.route("/failures.json")
def failures_json():
    """The same cached body as JSON, for scripts."""
    body, status = _serve_from_cache()
    return jsonify(body), status


@failures_bp.route("/failures/<cause>/resolved", methods=["POST"])
def failures_resolve(cause):
    payload = json.dumps({"note": request.form.get("note", ""), "fixTaskId": request.form.get("fixTaskId", "")})
    try:
        proc = _run_cli(["--write-mark", cause], stdin_text=payload)
    except (OSError, subprocess.TimeoutExpired) as exc:
        return jsonify({"error": str(exc)}), 502
    if proc.returncode == 2:
        return jsonify({"error": (proc.stdout or proc.stderr).strip()}), 400
    if proc.returncode != 0:
        return jsonify({"error": (proc.stderr or proc.stdout).strip()}), 502
    return redirect(url_for("failures-bp.failures_page"))
