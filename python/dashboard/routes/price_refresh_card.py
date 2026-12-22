"""Refresh card payload builder.

Pure function: take a run record (written by src/price-refresh/results.js
writeRunResults) and an optional trade-calculator diff screen route, and
produce the card payload the Workers tab renders.

Why pure: the Workers tab needs the same payload whether it is built inline
from a Flask view (routes/price_refresh_card.py) or composed by a future
scheduled-maintenance flow (HUB1192 · 5/5). Keeping the builder free of
Flask/OS coupling means the unit test can drive it without a running
dashboard or a real price-refresh run.

The trade-calculator diff screen route is looked up by grepping
/media/model-cache/github/trade-calculator for a "diff" screen. The current
repo has no such screen, so callers pass None and the link is reported as
an open item rather than a broken URL.
"""
from __future__ import annotations

import datetime
import json
import os
from pathlib import Path
from typing import Any

from flask import Blueprint, jsonify

price_refresh_card_bp = Blueprint("price-refresh-card-bp", __name__)


# Where writeRunResults() drops its JSON. Mirrors src/price-refresh/results.js
# DATA_DIR = path.resolve(__dirname, '..', 'data', 'price-refresh').
PRICE_REFRESH_DATA_DIR = Path(__file__).resolve().parent.parent.parent / "data" / "price-refresh"


def _find_latest_run_file() -> Path | None:
    """Return the most recently modified JSON under data/price-refresh/, or None."""
    if not PRICE_REFRESH_DATA_DIR.is_dir():
        return None
    files = list(PRICE_REFRESH_DATA_DIR.glob("*.json"))
    if not files:
        return None
    return max(files, key=lambda p: p.stat().st_mtime)


def _read_run_results(results_file: Path) -> list[dict[str, Any]]:
    """Parse a run JSON written by writeRunResults. Returns []. on read failure."""
    try:
        with results_file.open("r", encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, json.JSONDecodeError):
        return []
    results = data.get("results") if isinstance(data, dict) else None
    if not isinstance(results, list):
        return []
    return results


def _summarise_results(results: list[dict[str, Any]]) -> dict[str, Any]:
    """Aggregate a results array into the counts the card needs."""
    pages_read = 0
    items_changed = 0
    dead_links = 0
    for item in results:
        if not isinstance(item, dict):
            continue
        outcome = item.get("outcome")
        if outcome == "ok":
            pages_read += 1
            if "price" in item and item["price"] is not None:
                items_changed += 1
        elif outcome == "page_failed":
            dead_links += 1
    return {
        "pagesRead": pages_read,
        "itemsChanged": items_changed,
        "deadLinks": dead_links,
    }


def build_refresh_card(last_run: dict[str, Any] | None, diff_route: str | None) -> dict[str, Any]:
    """Build the refresh card payload for the Workers tab.

    Parameters
    ----------
    last_run:
        A run record as returned by src/price-refresh/index.js startPriceRefresh(),
        i.e. ``{runId: string, resultsFile: string}``. May be None when no run
        has been performed yet.
    diff_route:
        The trade-calculator diff screen route (e.g. ``"/trade/diff/<runId>"``).
        When None (the current default -- no diff screen exists yet in
        /media/model-cache/github/trade-calculator) the link is omitted and
        ``linkStatus`` reports "open item" so the UI can surface it as a
        known gap rather than a stale URL.

    Returns
    -------
    dict
        ``{lastRun, pagesRead, itemsChanged, deadLinks, link, linkStatus}``
        where ``link`` is only present when ``diff_route`` is not None.
    """
    payload: dict[str, Any] = {
        "lastRun": None,
        "pagesRead": 0,
        "itemsChanged": 0,
        "deadLinks": 0,
        "linkStatus": "open item",
    }

    if last_run is not None:
        payload["lastRun"] = {
            "runId": last_run.get("runId"),
            "resultsFile": last_run.get("resultsFile"),
        }
        results_file = last_run.get("resultsFile")
        if results_file:
            try:
                results_path = Path(results_file)
            except TypeError:
                results_path = PRICE_REFRESH_DATA_DIR
            if not results_path.is_absolute():
                results_path = PRICE_REFRESH_DATA_DIR / results_path
            summary = _summarise_results(_read_run_results(results_path))
            payload["pagesRead"] = summary["pagesRead"]
            payload["itemsChanged"] = summary["itemsChanged"]
            payload["deadLinks"] = summary["deadLinks"]
            # Fall back: if the results file is missing but we still have a
            # last_run, try the latest file on disk so the card shows something
            # rather than zeros when the explicit path is stale.
            if results_path.is_absolute() and not results_path.is_file():
                fallback = _find_latest_run_file()
                if fallback is not None:
                    summary = _summarise_results(_read_run_results(fallback))
                    payload["pagesRead"] = summary["pagesRead"]
                    payload["itemsChanged"] = summary["itemsChanged"]
                    payload["deadLinks"] = summary["deadLinks"]

    if diff_route:
        payload["link"] = diff_route
        payload["linkStatus"] = "available"

    # Fortnightly maintenance reminder: if the last run was more than 14 days
    # ago (or there is no last run at all), surface a text-only nudge. No
    # start handler -- the operator clicks "Run now" deliberately.
    last_run_at = None
    if payload.get("lastRun") and payload["lastRun"].get("startedAt"):
        last_run_at = payload["lastRun"]["startedAt"]
    payload["reminder"] = _compute_reminder(last_run_at)

    return payload


# 14 days in milliseconds -- mirrors src/maintenance/fortnight-reminder.js.
_FORTNIGHT_MS = 14 * 24 * 60 * 60 * 1000


def _compute_reminder(last_run_at: str | None) -> str:
    """Return a reminder string, or empty string when none is needed."""
    if not last_run_at:
        return "Fortnightly maintenance is due -- last run unknown."
    try:
        last = int(float(last_run_at))
    except (TypeError, ValueError):
        return "Fortnightly maintenance is due -- last run timestamp unreadable."
    now = int(float(datetime.now().timestamp() * 1000))
    if now - last >= _FORTNIGHT_MS:
        days = (now - last) // (24 * 60 * 60 * 1000)
        return f"Fortnightly maintenance is due ({days} days since last run)."
    return ""


# The trade-calculator diff screen route: grepped from
# /media/model-cache/github/trade-calculator for a "diff" screen. The current
# repo has no such screen, so the default is None and the link is reported as
# an open item.
_DIFF_ROUTE: str | None = None


def _find_last_run_started_at() -> str | None:
    """Return the startedAt timestamp of the most recent run, or None."""
    latest = _find_latest_run_file()
    if latest is None:
        return None
    results = _read_run_results(latest)
    if not results:
        return None
    # The most recent result's runId maps back to a run record; for simplicity
    # we use the file's mtime as a proxy for "when the last run completed".
    return str(int(latest.stat().st_mtime * 1000))


@price_refresh_card_bp.route("/api/price-refresh/card", methods=["GET"])
def api_price_refresh_card():
    """Serve the refresh card payload for the Workers tab."""
    # Find the latest run record. We look for a run record file (run-<id>.json)
    # that contains a runId and startedAt, falling back to the latest results
    # file if no explicit run record exists.
    last_run = None
    latest = _find_latest_run_file()
    if latest is not None:
        # Try to find a corresponding run record (run-<runId>.json) alongside
        # the results file. The convention is: results file is
        # <runId>-results.json and the run record is <runId>.json with a
        # "startedAt" field.
        run_record = latest.with_name(latest.stem.replace("-results", "")).with_suffix(".json")
        if run_record.is_file():
            try:
                with run_record.open("r", encoding="utf-8") as fh:
                    record = json.load(fh)
                if isinstance(record, dict) and "startedAt" in record:
                    last_run = {
                        "runId": record.get("runId"),
                        "resultsFile": str(latest),
                        "startedAt": record["startedAt"],
                    }
            except (OSError, json.JSONDecodeError):
                pass
    payload = build_refresh_card(last_run, _DIFF_ROUTE)
    return jsonify(payload)
