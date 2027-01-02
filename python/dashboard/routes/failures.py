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
from urllib.parse import quote

from flask import Blueprint, jsonify, redirect, render_template, request, url_for

failures_bp = Blueprint("failures-bp", __name__)

_REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
_CLI = os.path.join(_REPO_ROOT, "src", "lib", "failures-cli.js")
_TIMEOUT_S = 25
_TREND_DAYS = 7

_CACHE_DIR = os.path.join(os.path.expanduser("~"), ".local", "state", "agent-manager")
_CACHE_FILE = os.path.join(_CACHE_DIR, "failures-cache.json")
_LOCK_FILE = os.path.join(_CACHE_DIR, "failures-cache.lock")
# The friction ledger (agent-manager-pipeline-ops src/friction-ledger.js writes it; src/work-queue-data.js ledgerPath reads it with the same override).
# GET /failures/no-response only reads it.
_LEDGER_FILE = os.path.join(_CACHE_DIR, "friction-ledger.jsonl")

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
    # The state dir may not exist yet on a fresh machine; create it so the open below cannot fail with FileNotFoundError.
    os.makedirs(os.path.dirname(lock_file), exist_ok=True)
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


# ---- no-response findings: fingerprint rows of the friction ledger and whether their fix task is merged ----

_QUEUE_FOLDERS = ("pending", "review", "approved", "blocked", "done", "needs-clarification", "awaiting-confirm", "coordinating", "adhoc")
_ARCHIVE_FOLDERS = ("_archived_no_action", "_superseded")
_SAFE_TASK_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]*$")


def _ledger_path():
    """AGENT_MANAGER_FRICTION_LEDGER when set (read at call time), else _LEDGER_FILE."""
    return (os.environ.get("AGENT_MANAGER_FRICTION_LEDGER") or "").strip() or _LEDGER_FILE


def _read_ledger_counted(path):
    """(rows, skipped_lines, note). Read-only.

    Missing file: ([], 0, None). Any other OSError (a directory, no permission): ([], 0, note) with a visible note.
    Blank lines are ignored; a torn or non-JSON line, or one that is JSON but not an object, counts in skipped_lines.
    """
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            text = f.read()
    except FileNotFoundError:
        return [], 0, None
    except OSError as exc:
        return [], 0, f"friction ledger unreadable: {exc.strerror or exc}"
    rows, skipped = [], 0
    for line in text.splitlines():
        if not line.strip():
            continue
        try:
            row = json.loads(line)
        except ValueError:
            skipped += 1
            continue
        if isinstance(row, dict):
            rows.append(row)
        else:
            skipped += 1
    return rows, skipped, None


def _read_ledger(path):
    """The ledger's object rows in file order; [] for a missing or unreadable file."""
    return _read_ledger_counted(path)[0]


def _queue_dir():
    """AGENT_MANAGER_PIPELINE_DIR/queue (as routes/task_amend.py), or None when the variable is not set."""
    base = (os.environ.get("AGENT_MANAGER_PIPELINE_DIR") or "").strip()
    return os.path.join(base, "queue") if base else None


def _read_record(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _record_merged(rec):
    """Merged: a non-empty mergedAt, or a history entry with stage 'merged' (the rule of src/lib/failure-reader.js)."""
    if rec.get("mergedAt"):
        return True
    history = rec.get("history")
    return isinstance(history, list) and any(isinstance(h, dict) and h.get("stage") == "merged" for h in history)


def _find_record(qdir, task_id):
    """(record, stage) for one task id: the queue state folders, the drafting lanes, then the done archives; (None, None) when absent."""
    for state in _QUEUE_FOLDERS:
        rec = _read_record(os.path.join(qdir, state, f"{task_id}.json"))
        if rec is not None:
            return rec, state
    drafting = os.path.join(qdir, "drafting")
    try:
        lanes = sorted(os.listdir(drafting))
    except OSError:
        lanes = []
    for lane in lanes:
        rec = _read_record(os.path.join(drafting, lane, f"{task_id}.json"))
        if rec is not None:
            return rec, "drafting"
    for sub in _ARCHIVE_FOLDERS:
        rec = _read_record(os.path.join(qdir, "done", sub, f"{task_id}.json"))
        if rec is not None:
            return rec, "done"
    dated = os.path.join(qdir, "done", "_archived")
    try:
        months = sorted(os.listdir(dated))
    except OSError:
        months = []
    for month in months:
        rec = _read_record(os.path.join(dated, month, f"{task_id}.json"))
        if rec is not None:
            return rec, "done"
    return None, None


def _load_queue_rows(task_ids):
    """{task id: {stage, merged}} for the asked ids that have a record in the queue. Read-only.
    No queue configured, a queue folder that does not exist, or an id that is not a plain file name: left out (the finding shows as unknown)."""
    qdir = _queue_dir()
    if not qdir or not os.path.isdir(qdir):
        return {}
    out = {}
    for tid in task_ids:
        if not isinstance(tid, str) or not _SAFE_TASK_ID.match(tid):
            continue
        rec, stage = _find_record(qdir, tid)
        if rec is not None:
            out[tid] = {"stage": stage, "merged": _record_merged(rec)}
    return out


def _fp_key(row):
    key = row.get("key") if isinstance(row, dict) else None
    return key if isinstance(key, str) and key.startswith("fp:") else None


def _latest_text(rows, field):
    for r in reversed(rows):
        value = r.get(field)
        if isinstance(value, str) and value.strip():
            return value
    return None


def _no_response_rows(ledger_rows, queue_rows):
    """One row per fingerprint ('fp:' key) in first-seen order. Pure: no I/O.

    what_failed  the latest non-empty whatSeen of the group, else the fingerprint key itself
    sightings    the number of ledger rows with that key
    fix_task_id  the latest non-empty taskId of the group, else None
    stage/merged from queue_rows[fix_task_id]; a missing or unknown fix task is stage 'unknown', merged False (open)
    link         /api/task/<stage>/<id> when the task's record was found, else None
    """
    groups = {}
    for row in ledger_rows or []:
        key = _fp_key(row)
        if key:
            groups.setdefault(key, []).append(row)
    queue_rows = queue_rows or {}
    out = []
    for key, rows in groups.items():
        fix = _latest_text(rows, "taskId")
        known = queue_rows.get(fix) if fix else None
        stage = known.get("stage") if known and known.get("stage") else "unknown"
        out.append({
            "what_failed": _latest_text(rows, "whatSeen") or key,
            "sightings": len(rows),
            "fix_task_id": fix,
            "stage": stage,
            "merged": bool(known and known.get("merged") is True),
            "link": f"/api/task/{quote(stage, safe='')}/{quote(fix, safe='')}" if known and stage != "unknown" else None,
        })
    return out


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


@failures_bp.route("/failures/no-response")
def failures_no_response():
    """Findings filed through the dedupe gate (fp: rows of the friction ledger), each open until its fix task is merged. Read-only.

    JSON: rows, open_count, skipped_lines (torn or non-object ledger lines) and note (set when the ledger cannot be read).
    """
    ledger_rows, skipped, note = _read_ledger_counted(_ledger_path())
    ids = {r.get("taskId") for r in ledger_rows if _fp_key(r) and isinstance(r.get("taskId"), str)}
    rows = _no_response_rows(ledger_rows, _load_queue_rows(ids))
    return jsonify({
        "rows": rows,
        "open_count": sum(1 for r in rows if not r["merged"]),
        "skipped_lines": skipped,
        "note": note,
    }), 200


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
