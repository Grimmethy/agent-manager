"""The Workers tab's cards for the agent-manager-pipeline-ops workers built on src/worker-kit.js: the poll scout (`scout`) and, as they are built, the merge-ready checker (`checker`), the
merger (`merger`), the idle-cost steward (`steward`), the hub worker (`hub`) and the task atomizer (`atomizer`, docs/task-atomizer.md in that repo, 2026-11-13) (docs/poll-scout-worker.md
in that repo, 2026-11-04), and the first-pass report (`yield`, src/yield-report.js, 2026-12-13), whose card also shows its latest report (routes/yield_report_card.py), and the dead-end register (`deadend`,
src/dead-end-register.js), whose card also shows the open cases (routes/deadend_register_card.py) and the owner batch (routes/deadend_owner_batch_card.py).

Like the branch verifier and the Needs-Work worker they are NOT lanes: each is a CLI that the agent-manager watchdog triggers (a `watchdogScripts` entry in plugins.json starts a detached
drain when its input changed). One generic route reads what they leave behind, keyed by worker name, so a new worker is a name in WORKERS, not a new route:

  ledger   <state dir>/<name>-ledger.jsonl, append-only (src/worker-kit.js): one 'intent' row then one 'result' row per decision, or a single 'result' row for a no-action decision.
           A row is {at, mode, key, version, outcome, reason, evidence_keys, factsKey, phase, action, result, ...extra}; a HOLD-FOR-OWNER row carries the one question and a recommendation.
  marker   <state dir>/<name>-disabled (the on/off file the worker's tick checks first; <NAME>_DISABLED_PATH overrides it; the card's Turn off button writes it)
  trigger  <name>-trigger.json / .beat / -drain.lock (routes/worker_trigger.py)

State directory: $HOME/.local/state/pipeline-ops (each repo pins the same default in its own test). Event, not poll (ADR-0024): no timer of its own; it reads files the workers rewrite on
each tick, once per Workers-tab refresh. Fails soft everywhere; a worker with no trace at all has {configured: False} and its card stays hidden. GET never writes.
"""
import json
import logging
import os
import time
from datetime import datetime, timezone

from flask import Blueprint, jsonify, request

from routes.deadend_owner_batch_card import read_owner_batch, read_owner_batch_page
from routes.deadend_register_card import read_register
from routes.overseer_card import overseer_card
from routes.verifier_worker import _parse_ts, read_ledger_tail
from routes.worker_trigger import read_trigger
from routes.yield_report_card import read_investigation, read_report

pipeline_ops_workers_bp = Blueprint("pipeline-ops-workers-bp", __name__)

WORKERS = ("scout", "checker", "merger", "steward", "hub", "atomizer", "featuremanager", "yield", "shepherd", "hubsplit", "deadend")
RECENT_COUNT = 8
HOLDS_CAP = 50
HOLD = "HOLD-FOR-OWNER"
FAILED = ("failed", "refused", "ledger unwritable")


def _home(env):
    return env.get("HOME") or os.path.expanduser("~")


def _state_dir(env):
    return os.path.join(_home(env), ".local", "state", "pipeline-ops")


def _env(env):
    return os.environ if env is None else env


def ledger_path(name, env=None):
    env = _env(env)
    return str(env.get(f"{name.upper()}_LEDGER_PATH") or "").strip() or os.path.join(_state_dir(env), f"{name}-ledger.jsonl")


def switch_path(name, env=None):
    """The worker's on/off marker: the SAME file agent-manager-pipeline-ops src/worker-kit.js markerPath reads first thing each tick."""
    env = _env(env)
    return str(env.get(f"{name.upper()}_DISABLED_PATH") or "").strip() or os.path.join(_state_dir(env), f"{name}-disabled")


def read_switch(name, env=None):
    """{disabled, disabledAt}: the marker file is present = switched off. Any error reading it means ON (a broken switch must never look like a stopped worker)."""
    path = switch_path(name, env)
    if not os.path.isfile(path):
        return {"disabled": False, "disabledAt": None}
    disabled_at = None
    try:
        with open(path) as f:
            data = json.load(f)
        if isinstance(data, dict) and isinstance(data.get("disabledAt"), str):
            disabled_at = data["disabledAt"]
    except (OSError, ValueError):
        pass
    return {"disabled": True, "disabledAt": disabled_at}


def set_enabled(name, enabled, env=None, now=None):
    """Switch the worker on (remove the marker, idempotent) or off (write it atomically). Raises OSError on a filesystem failure; returns the new switch state."""
    path = switch_path(name, env)
    if enabled:
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
        return {"disabled": False, "disabledAt": None}
    stamp = datetime.fromtimestamp(time.time() if now is None else now, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w") as f:
        json.dump({"disabledAt": stamp}, f)
        f.write("\n")
    os.replace(tmp, path)
    return {"disabled": True, "disabledAt": stamp}


def decisions(rows):
    """The decisions: every RESULT row (an intent row alone is not a decision). Rows without a key are ignored."""
    return [r for r in rows if r.get("phase") == "result" and isinstance(r.get("key"), str) and isinstance(r.get("result"), str)]


def _failed(row):
    return str(row.get("result") or "").startswith(FAILED)


def build_worker(name, env=None, now=None, read_rows=read_ledger_tail, trigger=None, read_sw=read_switch):
    """The card payload for worker `name`. See the module docstring. Never raises."""
    env = _env(env)
    now = time.time() if now is None else now

    def safe(fn, default):
        try:
            return fn()
        except Exception:   # noqa: BLE001 -- the Workers tab must never fail because of this panel
            return default

    rows = safe(lambda: read_rows(ledger_path(name, env)), [])
    trigger_state = safe(trigger or (lambda: read_trigger(name, env, now)), None)
    switch = safe(lambda: read_sw(name, env), {"disabled": False, "disabledAt": None})
    # A report on disk is a trace of its own, so a report without a ledger still shows.
    report = read_report(env, _state_dir(env), now) if name == "yield" else None
    investigation = read_investigation(env, _state_dir(env)) if name == "yield" else None
    register = read_register(env, _state_dir(env), now) if name == "deadend" else None
    # A register that was never read and is not there is no trace; one that was read before still shows, as 'no data yet'.
    no_register = register is None or (register["state"] == "missing" and register["lastGoodAt"] is None)
    if not rows and trigger_state is None and not switch.get("disabled") and (report is None or report["state"] == "missing") and no_register:
        return {"configured": False, "name": name}

    owner_batch = read_owner_batch(env, _state_dir(env), now) if name == "deadend" else None

    ds = safe(lambda: decisions(rows), [])
    last_ts = max([t for t in (_parse_ts(r.get("at")) for r in rows) if t is not None], default=None)
    today = datetime.fromtimestamp(now, timezone.utc).strftime("%Y-%m-%d")
    today_counts, acted_today, failed_today = {}, 0, 0
    for r in ds:
        if str(r.get("at", ""))[:10] != today:
            continue
        label = r.get("outcome") or "no outcome"
        today_counts[label] = today_counts.get(label, 0) + 1
        if _failed(r):
            failed_today += 1
        elif r.get("mode") == "on" and r.get("action") not in (None, "none"):
            acted_today += 1
    latest = {}
    for r in ds:
        latest[r["key"]] = r
    by_outcome = {}
    for r in latest.values():
        label = r.get("outcome") or "no outcome"
        by_outcome[label] = by_outcome.get(label, 0) + 1
    holds = []
    for r in latest.values():
        if r.get("outcome") != HOLD:
            continue
        t = _parse_ts(r.get("at"))
        holds.append({"key": r["key"], "question": r.get("question") or r.get("reason"), "recommendation": r.get("recommendation"), "at": r.get("at"),
                      "ageS": max(0, int(now - t)) if t is not None else None})
    holds.sort(key=lambda h: (-(h["ageS"] if h["ageS"] is not None else -1), str(h["key"])))
    last_mode = next((r.get("mode") for r in reversed(rows) if r.get("mode")), None)
    return {
        **({"report": report} if report is not None else {}),
        **({"investigation": investigation} if investigation is not None else {}),
        **({"register": register} if register is not None else {}),
        **({"ownerBatch": owner_batch} if owner_batch is not None else {}),
        "configured": True,
        "name": name,
        "mode": last_mode,
        "switch": switch,
        "trigger": trigger_state,
        "lastTickAt": datetime.fromtimestamp(last_ts, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ") if last_ts is not None else None,
        "lastTickAgeS": max(0, int(now - last_ts)) if last_ts is not None else None,
        "today": today_counts,
        "actedToday": acted_today,
        "failedToday": failed_today,
        "decisions": len(ds),
        "items": {"total": len(latest), "byOutcome": by_outcome},
        "holdCount": len(holds),
        "holds": holds[:HOLDS_CAP],
        "recent": [{"at": r.get("at"), "key": r.get("key"), "outcome": r.get("outcome"), "mode": r.get("mode"), "action": r.get("action"), "result": r.get("result"),
                    "reason": r.get("reason")} for r in ds[-RECENT_COUNT:]][::-1],
    }


CLOUD_LEDGER = "cloud"
PROMOTION_WINDOW_S = 7 * 24 * 3600
log = logging.getLogger(__name__)


def promotion_path(env=None):
    """The cloud promotion ledger: CLOUD_PROMOTION_LEDGER (agent-manager-pipeline-ops src/cloud-promotion.js), else <state dir>/cloud-promotion.jsonl."""
    env = _env(env)
    return str(env.get("CLOUD_PROMOTION_LEDGER") or "").strip() or os.path.join(_state_dir(env), "cloud-promotion.jsonl")


def _read_jsonl(path):
    """Every JSON object row of a JSONL file, read once. Raises OSError if the file cannot be read; lines that are not JSON objects are skipped."""
    rows = []
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                row = json.loads(line)
            except ValueError:
                continue
            if isinstance(row, dict):
                rows.append(row)
    return rows


def cloud_dependency_summary(ledger_path, promotion_path):
    """The Workers tab's cloud-dependency line. Reads the call-site ledger and the promotion ledger once each. An unreadable call-site ledger is {unknown: true} plus one 'cloud-dependency:' log line;
    an unreadable promotion ledger counts as no promotions (fails soft)."""
    try:
        ledger_rows = _read_jsonl(ledger_path)
    except (OSError, UnicodeDecodeError) as exc:
        log.warning("cloud-dependency: call-site ledger unreadable (%s): %s", ledger_path, exc)
        return {"unknown": True}
    try:
        promo_rows = _read_jsonl(promotion_path)
    except (OSError, UnicodeDecodeError):
        promo_rows = []
    cutoff = time.time() - PROMOTION_WINDOW_S
    sites = {}
    for r in ledger_rows:
        key = r.get("call_site") or r.get("what_it_is")
        if key is None:
            continue
        sites[str(key)] = r   # the latest row for a call site wins
    promoted = set()
    for r in promo_rows:
        if r.get("promoted") is not True:
            continue
        t = _parse_ts(r.get("at"))
        if t is None or t < cutoff:
            continue
        promoted.add(str(r.get("call_site") or ""))
    rows = [{
        "what_it_is": r.get("what_it_is"),
        "model": r.get("model"),
        "uses_this_week": r.get("uses_this_week"),
        "size_reduction_task": r.get("size_reduction_task"),
        "size_reduction_stage": r.get("size_reduction_stage"),
        "local_trials_passed": r.get("local_trials_passed"),
        "local_capable": r.get("local_capable"),
    } for r in sites.values()]
    n, m = len(sites), len(promoted)
    return {"unknown": False, "call_sites": n, "promoted_this_week": m,
            "line": f"cloud-dependent: {n} call sites \u00b7 {m} promoted this week", "rows": rows}


@pipeline_ops_workers_bp.route("/api/pipeline-ops-workers")
def api_pipeline_ops_workers():
    """The card payloads of every pipeline-ops worker for the Workers tab: {workers: {<name>: payload}}. See build_worker."""
    workers = {name: build_worker(name) for name in WORKERS}
    # The overseer is not a worker-kit worker (no switch here): its card is only there once it has parked-task rows to count (routes/overseer_card.py).
    card = overseer_card()
    if card["configured"]:
        workers["overseer"] = card
    env = _env(None)
    cloud = cloud_dependency_summary(ledger_path(CLOUD_LEDGER, env), promotion_path(env))
    return jsonify({"workers": workers, "cloud_dependency": cloud})


@pipeline_ops_workers_bp.route("/api/pipeline-ops-workers/deadend/batch")
def api_deadend_owner_batch():
    """One page of one cause of the dead-end owner batch (?cause=&page=), read only. See routes/deadend_owner_batch_card.py."""
    env = _env(None)
    page = request.args.get("page", default=1, type=int)
    got = read_owner_batch_page(env, _state_dir(env), time.time(), request.args.get("cause", ""), page)
    if got["state"] == "unknown-cause":
        return jsonify({"error": "the owner batch has no such cause"}), 404
    return jsonify(got)


@pipeline_ops_workers_bp.route("/api/pipeline-ops-workers/<name>/enabled", methods=["POST"])
def api_pipeline_ops_worker_enabled(name):
    """The card's Turn on / Turn off button: body {enabled: bool}. Off writes the marker the worker's tick checks first; on removes it. An unknown worker is a 404 and a bad body a 400; neither writes."""
    if name not in WORKERS:
        return jsonify({"error": f"unknown worker: {name}"[:120]}), 404
    body = request.get_json(silent=True)
    if not isinstance(body, dict) or not isinstance(body.get("enabled"), bool):
        return jsonify({"error": "body must be {\"enabled\": true|false}"}), 400
    try:
        switch = set_enabled(name, body["enabled"])
    except OSError as exc:
        return jsonify({"error": f"could not change the switch: {exc}"[:240]}), 500
    return jsonify({"name": name, "enabled": body["enabled"], "switch": switch})
