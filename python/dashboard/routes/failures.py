"""Failures tab: one row per failure cause, from the FF-1 reader (src/lib/failure-reader.js).

Python never touches the marks file. The Node CLI (src/lib/failures-cli.js) is the only
reader and the only writer of the resolved marks.

The GET /failures route serves a JSON cache (failures-cache.json) that the CLI writes
in --refresh mode. The cache is refreshed in the background via Popen; concurrent
requests coordinate with an O_CREAT|O_EXCL lock file (failures-cache.lock).
"""
import json
import os
import re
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


def _acquire_lock(lock_file=None):
    """Try to create the lock file with O_CREAT|O_EXCL.

    If the existing lock is stale (>1800 s), remove it once and retry.
    Returns True on success, False if another process holds a fresh lock.
    """
    lock_file = lock_file or _LOCK_FILE
    try:
        fd = os.open(lock_file, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
        os.close(fd)
        return True
    except FileExistsError:
        pass
    # Existing lock: check staleness
    try:
        mtime = os.path.getmtime(lock_file)
        if (datetime.now(timezone.utc).timestamp() - mtime) > _LOCK_STALE_S:
            os.remove(lock_file)
            # One retry: try again with O_CREAT|O_EXCL
            fd = os.open(lock_file, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
            os.close(fd)
            return True
    except OSError:
        pass
    return False


def _remove_lock(lock_file=None):
    """Best-effort removal of the lock file."""
    try:
        os.remove(lock_file or _LOCK_FILE)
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


_DAY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_DRAFTING_GROUP = "drafting-model"


def _valid_day(text):
    """True for an empty filter or a real YYYY-MM-DD date."""
    if not text:
        return True
    if not _DAY_RE.match(text):
        return False
    try:
        datetime.strptime(text, "%Y-%m-%d")
    except ValueError:
        return False
    return True


def _drafting_paths(frm, to):
    key = f"{frm or 'recent'}_{to or 'now'}"
    base = os.path.join(_CACHE_DIR, f"failures-drafting-{key}")
    return base + ".json", base + ".lock"


def _serve_drafting(frm, to):
    """The Drafting model grouping (FF-5), cached per date range like the cause rows.

    Returns (body, status). body: status ok | refreshing | error, models, turnsSource, turnsError, from, to, message.
    A model-stats.db that cannot be read is not an error here: the body carries turnsError and the pieces still show.
    """
    empty = {"models": [], "turnsSource": None, "turnsError": None, "from": frm, "to": to, "computedAt": None, "ageMinutes": None}
    if not _valid_day(frm) or not _valid_day(to):
        return dict(empty, status="error", message="Dates must be real days written YYYY-MM-DD."), 400
    cache_file, lock_file = _drafting_paths(frm, to)
    try:
        age = datetime.now(timezone.utc).timestamp() - os.path.getmtime(cache_file)
        if age < _FRESHNESS_S:
            with open(cache_file, "r", encoding="utf-8") as f:
                data = json.load(f)
            if data.get("error"):
                return dict(empty, status="error", message=data["error"]), 200
            return dict(empty, status="ok", models=data.get("models") or [], turnsSource=data.get("turnsSource"),
                        turnsError=data.get("turnsError"), computedAt=data.get("computedAt"),
                        ageMinutes=round(age / 60), **{"from": data.get("from") or frm, "to": data.get("to") or to}), 200
    except (OSError, ValueError):
        pass
    if not _acquire_lock(lock_file):
        try:
            running = round((datetime.now(timezone.utc).timestamp() - os.path.getmtime(lock_file)) / 60)
        except OSError:
            running = 0
        message = f"Refresh in progress, started {running} minutes ago. A refresh that died is retried by the first page load after {_LOCK_STALE_S // 60} minutes."
        return dict(empty, status="refreshing", message=message), 200
    args = ["node", _CLI, "--drafting-model", "--cache", cache_file, "--lock", lock_file]
    if frm:
        args += ["--from", frm]
    if to:
        args += ["--to", to]
    try:
        Popen(args, stdin=DEVNULL, stdout=DEVNULL, stderr=DEVNULL, start_new_session=True)
    except OSError as exc:
        _remove_lock(lock_file)
        return dict(empty, status="error", message=str(exc)), 200
    return dict(empty, status="refreshing", message="Refreshing in background"), 200


def _missing_rows():
    """Ready tasks with no dispatch queue entry, as the overseer last wrote them (agent-manager-pipeline-ops src/overseer-missing.js), beside the
    dispatch queue file (same override as src/dispatch-queue-store.js). No file, an unreadable one or an empty list: no rows."""
    queue = os.environ.get("AGENT_MANAGER_DISPATCH_QUEUE") or os.path.join(_CACHE_DIR, "dispatch-queue.json")
    try:
        with open(os.path.join(os.path.dirname(queue), "overseer-missing-from-queue.json"), "r", encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return []
    return [r for r in data if isinstance(r, dict) and r.get("taskId")] if isinstance(data, list) else []


@failures_bp.route("/failures")
def failures_page():
    """The Failures page (the dashboard's Failures tab shows it): the cached rows, each with its 7-day trend.

    ?group=grill-model shows the Feature Forge pieces grouped by the model that grilled their feature (FF-3) instead.
    """
    if request.args.get("group", "") == _DRAFTING_GROUP:
        frm, to = request.args.get("from", "").strip(), request.args.get("to", "").strip()
        body, status = _serve_drafting(frm, to)
        return render_template(
            "failures.html",
            rows=[], resolved={}, days=_TREND_DAYS, group=_DRAFTING_GROUP, grillModels=[],
            drafting=body, dateFrom=frm, dateTo=to, missing=_missing_rows(),
            status=body.get("status"), ageMinutes=body.get("ageMinutes"), message=body.get("message"),
        ), status
    body, status = _serve_from_cache()
    rows = [dict(r, trend=_trend(r)) for r in (body.get("rows") or [])]
    return render_template(
        "failures.html",
        rows=rows,
        resolved=body.get("resolved") or {},
        days=_TREND_DAYS,
        group=request.args.get("group", ""),
        grillModels=body.get("grillModels") or [],
        missing=_missing_rows(),
        status=body.get("status"),
        ageMinutes=body.get("ageMinutes"),
        message=body.get("message"),
    ), status


@failures_bp.route("/failures/drafting-model.json")
def failures_drafting_json():
    """The Drafting model grouping as JSON (?from=YYYY-MM-DD&to=YYYY-MM-DD, both optional)."""
    body, status = _serve_drafting(request.args.get("from", "").strip(), request.args.get("to", "").strip())
    return jsonify(body), status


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
