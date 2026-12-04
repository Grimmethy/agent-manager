"""Failures tab: one row per failure cause, from the FF-1 reader (src/lib/failure-reader.js).

Python never touches the marks file. The Node CLI (src/lib/failures-cli.js) is the only
reader and the only writer of the resolved marks.
"""
import json
import os
import subprocess
from datetime import datetime, timedelta, timezone

from flask import Blueprint, jsonify, redirect, render_template, request, url_for

failures_bp = Blueprint("failures-bp", __name__)

_REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
_CLI = os.path.join(_REPO_ROOT, "src", "lib", "failures-cli.js")
_TIMEOUT_S = 25
_TREND_DAYS = 7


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


@failures_bp.route("/failures")
def failures_page():
    data, error = _load()
    if error is not None:
        return render_template("failures.html", rows=[], resolved={}, days=_TREND_DAYS, error=error), 502
    rows = data.get("rows", [])
    for row in rows:
        row["trend"] = _trend(row)
    return render_template(
        "failures.html",
        rows=rows,
        resolved=data.get("resolved", {}),
        days=_TREND_DAYS,
        error=None,
    )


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
