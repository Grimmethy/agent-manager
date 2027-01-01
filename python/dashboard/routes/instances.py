from flask import Blueprint, abort, jsonify, request

from datetime import datetime, timedelta, timezone
import sqlite3
import json
import os
import re
import signal
import subprocess
import sys

# The app.py helpers these views call (ENV_FILE_PATH, OTHER_STALE_SECONDS, PACKAGE_ROOT, WORKING_STALE_SECONDS, _expected_instance_ids, _active_project_label, _find_task_record_anywhere, _has_instance_id_column, _hub_label_index, _queue_dir_for_project_label, _worker_project_info, _is_live_worker_instance, _kill_and_requeue_instance, _read_pipeline_history_events, _recent_task_ids_for_instance, _relocate_task_to_pending, _scan_recently_completed_tasks, get_hub_data_provider, instances_dir, model_stats_db_path, parse_hb_timestamp, queue_dir, read_env_file, read_json_safe) are
# imported lazily inside each view: app.py imports THIS module to register the
# blueprint, so a top-level `from app import ...` is a circular import that only
# fails when app.py is the entrypoint (how the dashboard runs). By the time a view
# runs, app.py is fully initialised and the import is just a dict lookup. (Same
# pattern as routes/concepts.py, routes/second_brain.py, routes/reports.py.)

instances_bp = Blueprint("instances-bp", __name__)
from routes.pause import pause_bp  # noqa: E402  (machine pauses, nested here so app.py needs no change)
instances_bp.register_blueprint(pause_bp)
from routes.nodes import nodes_bp  # noqa: E402  (node registry list, nested here so app.py needs no change)
instances_bp.register_blueprint(nodes_bp)


def lane_fields_for(instance_id, lane_defs):
    """Return the three lane-metadata keys that every /api/instances entry should carry.

    Pure function: no I/O, no Flask, no import of app.  Used both by the route
    (after a single call to worker_lane_defs() per request) and by tests.

    provider:  "cloud" when lane.provider == "cloud" or lane.cloud is True;
               "script" when lane.provider == "script" or lane.script is True;
               otherwise "local".
    taskClasses:  lane.taskClasses when it is a list, else None.
    tierB:  lane.tier when it is a number, else None.

    An instance_id with no matching lane (reviewers, watchdog, apply-loop,
    unknown ids) and an empty lane_defs list both yield three Nones -- the
    route never guesses when it has no lane definition to consult.
    """
    lane = None
    if lane_defs:
        for l in lane_defs:
            if isinstance(l, dict) and l.get("id") == instance_id:
                lane = l
                break
    if lane is None:
        return {"provider": None, "taskClasses": None, "tierB": None}
    provider = "local"
    if lane.get("provider") == "cloud" or lane.get("cloud") is True:
        provider = "cloud"
    elif lane.get("provider") == "script" or lane.get("script") is True:
        provider = "script"
    task_classes = lane.get("taskClasses") if isinstance(lane.get("taskClasses"), list) else None
    tier = lane.get("tier")
    tier_b = tier if isinstance(tier, (int, float)) and not isinstance(tier, bool) else None
    return {"provider": provider, "taskClasses": task_classes, "tierB": tier_b}


@instances_bp.route("/api/instances")
def api_instances():
    from app import (
        OTHER_STALE_SECONDS, WORKING_STALE_SECONDS, _expected_instance_ids, _heartbeat_owner_alive,
        instances_dir, is_reviewer_instance_id, lane_does_review, parse_hb_timestamp, read_heartbeat_safe, worker_lane_defs,
    )
    results = []
    seen_ids = set()
    inst_dir = instances_dir()
    if inst_dir and inst_dir.is_dir():
        for f in sorted(inst_dir.glob("*.json")):
            data = read_heartbeat_safe(f)
            if not data or not data.get("lastHeartbeat"):
                continue
            if lane_does_review() and is_reviewer_instance_id(data["instanceId"]):
                continue
            seen_ids.add(data["instanceId"])
            last_hb = parse_hb_timestamp(data["lastHeartbeat"])
            age = (datetime.now(timezone.utc) - last_hb).total_seconds() if last_hb else None
            threshold = WORKING_STALE_SECONDS if data.get("status") == "working" else OTHER_STALE_SECONDS
            # stateSince is written by Write-HeartbeatFile on every state transition
            # (status/pass/task change); age it server-side so the first paint is right
            # even before the client's 1s ticker takes over.
            state_age = None
            if data.get("stateSince"):
                since = parse_hb_timestamp(data["stateSince"])
                if since:
                    state_age = (datetime.now(timezone.utc) - since).total_seconds()
            results.append({
                **data,
                "heartbeatAgeSeconds": round(age) if age is not None else None,
                "stateAgeSeconds": round(state_age) if state_age is not None else None,
                "stale": age is not None and age > threshold,
                "staleThresholdSeconds": threshold,
                # Is the daemon behind a stale heartbeat still running? The Workers tab says "idle, waiting" for a live one and "dead" for a gone one. None when not stale.
                "processAlive": _heartbeat_owner_alive(data) if age is not None and age > threshold else None,
            })
    # Fill in a placeholder "offline" card for every daemon this machine would normally start: its own lanes from the lane registry
    # (_expected_instance_ids), plus the reviewers and the watchdog only when an active repo root is set.
    # but that has no (fresh-enough) heartbeat file on disk -- previously the Workers tab
    # went entirely blank ("No instances found -- is the pipeline running?") whenever the
    # pipeline was stopped from a clean state, instead of showing operators which workers
    # exist and that they're simply not running.
    if inst_dir is not None:
        for instance_id in _expected_instance_ids():
            if instance_id in seen_ids:
                continue
            results.append({
                "instanceId": instance_id,
                "status": "offline",
                "pid": None,
                "model": None,
                "currentTaskId": None,
                "currentPass": None,
                "lastHeartbeat": None,
                "heartbeatAgeSeconds": None,
                "stateAgeSeconds": None,
                "stale": False,
                "staleThresholdSeconds": None,
            })
    # HUB#### of whatever each worker is on, so a hub in progress is recognisable on the card (Workers tab).
    from app import _active_project_label, _find_task_record_anywhere, _hub_label_index, _worker_project_info, get_hub_data_provider, queue_dir
    qdir = queue_dir()
    active_label = _active_project_label()
    hub_indexes = {}
    for r in results:
        if not r.get("currentTaskId"):
            continue
        # Which project the task belongs to (a lane can be running a borrowed suite project's task; docs/design-notes/idle-pool-borrowing.md), and
        # its hub looked up in THAT project's queue, not the active one's.
        project, borrowed, task_qdir = _worker_project_info(r, active_label, qdir)
        r["projectLabel"] = project
        r["borrowed"] = borrowed
        if task_qdir:
            key = str(task_qdir)
            if key not in hub_indexes:
                hub_indexes[key] = _hub_label_index(task_qdir)
            # A task that has left this queue must not keep a hub label from a stale subTasks or id-prefix match: report no hub for it.
            task_rec, _ = _find_task_record_anywhere(task_qdir, r["currentTaskId"])
            if task_rec is None:
                r["hub"] = None
            else:
                r["hub"] = get_hub_data_provider().hub_info_for_task(r["currentTaskId"], task=task_rec, index=hub_indexes[key], qdir=task_qdir)
    # Operator on/off switch (src/worker-switch.js): worker lanes carry `switchable` and `disabled` so the Workers tab can draw the toggle. A switched-off worker
    # that is still finishing a task shows status working with disabled true ("turning off after this task"); once idle its heartbeat status is disabled.
    from worker_switch import disabled_workers, is_switchable, enabled_until, until_passed
    off = disabled_workers()
    for r in results:
        if is_switchable(r.get("instanceId")):
            r["switchable"] = True
            on_until = enabled_until(r["instanceId"])
            # A passed on-until time is off now, even before the lane's own tick writes the disabled marker (the node rule: worker-switch.js isSwitchedOff).
            r["disabled"] = r["instanceId"] in off or until_passed(on_until)
            r["onUntil"] = on_until
    # Lane metadata (HUB0325 · 1/6): one call per request, cached for a few seconds
    # by worker_lane_defs() -- no new subprocess per poll.
    try:
        lane_defs = worker_lane_defs()
    except Exception:
        lane_defs = []
    for r in results:
        r.update(lane_fields_for(r.get("instanceId"), lane_defs))
    results.sort(key=lambda r: r.get("instanceId") or "")
    return jsonify(results)


@instances_bp.route("/api/instances/<instance_id>/enabled", methods=["POST"])
def api_instance_set_enabled(instance_id):
    """Operator switch for one worker lane (Workers tab toggle): body {"enabled": true|false, "hours": N}. Off means the worker keeps running but claims, resumes and
    borrows nothing from its next tick (a task already in flight finishes first); on undoes it. Only worker lanes have a switch. Switching a worker OFF requires it
    to be a defined lane (src/lanes.js), so a typo cannot leave a stray marker; switching ON is always allowed, which also clears a stale marker. This route never
    touches the pipeline: it only writes or removes a marker file (src/worker-switch.js).
    
    When enabled=True and hours is provided, the lane switches itself off after N hours (now + hours). hours must be a number > 0.
    When enabled=False, hours is ignored (returns 400 if provided).
    Response includes onUntil: ISO string when hours was provided and enabled=True, else null."""
    from app import worker_lane_ids
    from worker_switch import disabled_workers, is_switchable, set_worker_enabled
    body = request.get_json(silent=True) or {}
    enabled = body.get("enabled")
    if not isinstance(enabled, bool):
        abort(400, description="body must be {\"enabled\": true|false}")
    if not is_switchable(instance_id):
        abort(400, description=f"'{instance_id}' is not a worker lane that can be switched")
    if not enabled:
        lanes = worker_lane_ids()
        if lanes and instance_id not in lanes:
            abort(404, description=f"'{instance_id}' is not a defined worker lane")
    # Validate hours
    hours = body.get("hours")
    if hours is not None:
        if not isinstance(hours, (int, float)) or isinstance(hours, bool):
            abort(400, description="hours must be a number")
        if enabled:
            if hours <= 0:
                abort(400, description="hours must be greater than 0")
        else:
            abort(400, description="hours cannot be set when disabling")
    ok, error = set_worker_enabled(instance_id, enabled, hours=hours if enabled else None)
    if not ok:
        abort(500, description=error)
    # Determine onUntil
    from worker_switch import enabled_until
    on_until = enabled_until(instance_id) if enabled and hours is not None else None
    return jsonify({
        "instanceId": instance_id,
        "enabled": enabled,
        "disabled": instance_id in disabled_workers(),
        "onUntil": on_until,
    })


# Reviewer restart (the Restart route also takes 'reviewer' and 'reviewer-<n>'): one SIGTERM to the reviewer daemon's pid, after its pid file and
# /proc cmdline are checked. The reviewer restarts after its current review; nothing is started here, and restart-lane.sh is not used.
_REVIEWER_RESTART_NAME = re.compile(r"^reviewer(?:-(\d+))?$")
_REVIEWER_RESTART_NOTE = "the reviewer restarts after its current review"


def _send_signal(pid, sig):
    """Send one signal to one pid. A module-level seam: the route tests replace it with a fake so no real signal is sent."""
    os.kill(pid, sig)


def _proc_cmdline(pid):
    """The /proc/<pid>/cmdline of a process as one string (NULs turned into spaces), or None when the process is gone."""
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            return f.read().replace(b"\0", b" ").decode("utf-8", "replace")
    except OSError:
        return None


def _reviewer_pid_dir():
    """The pids directory, the same one scripts/restart-lane.sh uses (AGENT_MANAGER_PID_DIR, else ~/.local/state/agent-manager/pids)."""
    return os.environ.get("AGENT_MANAGER_PID_DIR") or os.path.join(os.path.expanduser("~"), ".local", "state", "agent-manager", "pids")


def _restart_reviewer(name, match):
    """Restart route for 'reviewer' / 'reviewer-<n>': read the pid file, check the pid is scripts/review-runner.sh, send one SIGTERM."""
    n = match.group(1)
    pid_file = os.path.join(_reviewer_pid_dir(), f"review-runner-{n}.pid" if n else "review-runner.pid")
    try:
        with open(pid_file, encoding="utf-8") as f:
            raw = f.read().strip()
    except OSError:
        return jsonify({"ok": False, "reviewer": name, "error": "not running"}), 200
    try:
        pid = int(raw)
    except ValueError:
        return jsonify({"ok": False, "reviewer": name, "error": f"pid file {pid_file} does not hold a pid"}), 409
    if pid <= 0:
        return jsonify({"ok": False, "reviewer": name, "error": f"pid file {pid_file} does not hold a pid"}), 409
    cmdline = _proc_cmdline(pid)
    if cmdline is None:
        return jsonify({"ok": False, "reviewer": name, "pid": pid, "error": "not running"}), 200
    if "scripts/review-runner.sh" not in cmdline:
        return jsonify({"ok": False, "reviewer": name, "pid": pid, "error": f"pid {pid} is not scripts/review-runner.sh; nothing was signalled"}), 409
    try:
        _send_signal(pid, signal.SIGTERM)
    except ProcessLookupError:
        return jsonify({"ok": False, "reviewer": name, "pid": pid, "error": "not running"}), 200
    except OSError as e:
        return jsonify({"ok": False, "reviewer": name, "pid": pid, "error": f"could not signal pid {pid}: {e}"}), 500
    return jsonify({"ok": True, "reviewer": name, "pid": pid, "note": _REVIEWER_RESTART_NOTE}), 200


@instances_bp.route("/api/instances/<instance_id>/restart", methods=["POST"])
def api_instance_restart(instance_id):
    """Planned restart of one worker lane (Workers tab Restart button; HUB1316, 2026-12-08): runs scripts/restart-lane.sh, which checks the lane's
    daemon pid really is local-worker.sh <lane>, writes the restart marker instances/<lane>.restart and sends that one pid SIGTERM. The watchdog starts
    the lane again at its next tick (no 300 s stale wait); the new pid shows on the card once its first heartbeat lands. Only defined worker lanes
    (src/lanes.js) can be restarted. 200 {"ok": true, "pid": <old pid>, ...}; 404 unknown lane; 409 {"ok": false, "error"} when the script refused."""
    reviewer_match = _REVIEWER_RESTART_NAME.match(instance_id)
    if reviewer_match:
        return _restart_reviewer(instance_id, reviewer_match)
    from app import instances_dir, worker_lane_ids
    lanes = worker_lane_ids()
    if not instance_id.startswith("worker-") or instance_id not in (lanes or []):
        abort(404, description=f"'{instance_id}' is not a defined worker lane")
    inst_dir = instances_dir()
    if inst_dir is None:
        abort(404, description="no active pipeline")
    repo_root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
    env = {**os.environ, "AGENT_MANAGER_INSTANCES_DIR": str(inst_dir)}
    try:
        res = subprocess.run(["bash", os.path.join(repo_root, "scripts", "restart-lane.sh"), instance_id],
                             capture_output=True, text=True, cwd=repo_root, env=env, timeout=30)
    except (OSError, subprocess.TimeoutExpired) as e:
        return jsonify({"ok": False, "lane": instance_id, "error": f"could not run restart-lane.sh: {e}"}), 500
    try:
        body = json.loads((res.stdout or "").strip().splitlines()[-1])
    except (ValueError, IndexError):
        body = {"ok": False, "lane": instance_id, "error": (res.stderr or res.stdout or "restart-lane.sh printed nothing").strip()[:300]}
    if body.get("ok"):
        body["note"] = "the watchdog starts the lane again at its next tick"
    return jsonify(body), (200 if body.get("ok") else 409)


def _run_pinned_lane_cli(args):
    """Run src/pinned-lane-cli.js (the one place that switches a cloud lane on for a pin and off again) and return (http status, parsed json).
    The CLI prints exactly one JSON line; exit 1 with {"error": ...} means it refused (nothing was changed). Pin and unpin are rare operator
    actions, so one node start per call is fine here (the dashboard's polling routes never call it)."""
    from app import get_pipeline_dir
    pipeline_dir = get_pipeline_dir()
    if not pipeline_dir:
        return 404, {"error": "no active pipeline"}
    repo_root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
    env = {**os.environ, "AGENT_MANAGER_PIPELINE_DIR": str(pipeline_dir)}
    try:
        res = subprocess.run(["node", os.path.join(repo_root, "src", "pinned-lane-cli.js"), *args], capture_output=True, text=True, cwd=repo_root, env=env)
    except OSError as e:
        return 500, {"error": f"could not run node: {e}"}
    try:
        body = json.loads((res.stdout or "").strip().splitlines()[-1])
    except (ValueError, IndexError):
        return 500, {"error": (res.stderr or res.stdout or "pinned-lane-cli printed nothing").strip()[:300]}
    return (200 if res.returncode == 0 else 409), body


@instances_bp.route("/api/pin-task", methods=["POST"])
def api_pin_task():
    """Pin a PENDING task to an otherwise-OFF cloud lane (src/pinned-lane.js): the lane's gateway and switch go on for that one task and off again
    when the task has left the lane (the watchdog's settle, `pinned-lane-cli.js settle`). Body {"taskId", "laneId"}. 409 with {"error"} when refused
    (lane already on, not a cloud lane, task not pending, second pin on the lane, no gateway unit): nothing was changed."""
    body = request.get_json(silent=True) or {}
    task_id, lane_id = body.get("taskId"), body.get("laneId")
    if not isinstance(task_id, str) or not isinstance(lane_id, str) or not task_id or not lane_id:
        abort(400, description="body must include taskId and laneId as strings")
    project = body.get("project")
    if project is not None and (not isinstance(project, str) or not project.strip()):
        abort(400, description="project must be a non-empty string when given")
    args = ["pin", task_id, lane_id]
    if project:
        args += ["--project", project]
    status, out = _run_pinned_lane_cli(args)
    return jsonify(out), status


@instances_bp.route("/api/unpin-task", methods=["POST"])
def api_unpin_task():
    """Unpin a task by taskId (and optional laneId) via src/pinned-lane.js's unpin function.
    Body: {taskId (required), project?, laneId?}. Returns the JS module's response body
    describing what was cleared (e.g. "stale record stamp on t-stale (lane worker-pintest held no pin)"
    or "lane worker-xxx pin cleared")."""
    from app import get_pipeline_dir
    body = request.get_json(silent=True) or {}
    task_id = body.get("taskId")
    if not isinstance(task_id, str) or not task_id:
        abort(400, description="taskId is required")
    lane_id = body.get("laneId")
    project = body.get("project")

    pipeline_dir = get_pipeline_dir()
    if not pipeline_dir:
        return 404, {"error": "no active pipeline"}

    repo_root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
    env = {**os.environ, "AGENT_MANAGER_PIPELINE_DIR": str(pipeline_dir)}

    # Build the call: require pinned-lane.js, call unpin(taskId, laneId, opts), print JSON result.
    # opts.queueDir is derived from the project (if given) or the active pipeline's queue/.
    # opts.instancesDir defaults to the standard instances dir.
    node_script = (
        "const pl = require(process.argv[1]); "
        "const opts = JSON.parse(process.argv[2]); "
        "try { const r = pl.unpin(process.argv[3], process.argv[4] || undefined, opts); console.log(JSON.stringify(r)); } "
        "catch(e) { console.error(e.message); process.exit(1); }"
    )

    # Determine queueDir: if project is given, look it up; otherwise use the active pipeline's queue.
    from app import _queue_dir_for_project_label, queue_dir as _queue_dir_fn, instances_dir as _instances_dir_fn
    qdir = _queue_dir_for_project_label(project) if project else _queue_dir_fn()
    if not qdir:
        return 404, {"error": "could not determine queue directory"}

    instances_dir_val = str(_instances_dir_fn())

    args = [
        "node",
        "-e", node_script,
        os.path.join(repo_root, "src", "pinned-lane.js"),
        json.dumps({"queueDir": str(qdir), "instancesDir": instances_dir_val}),
        task_id,
        lane_id or "",
    ]

    try:
        res = subprocess.run(args, capture_output=True, text=True, cwd=repo_root, env=env, timeout=30)
    except subprocess.TimeoutExpired:
        return 504, {"error": "pinned-lane unpin timed out"}
    except OSError as e:
        return 500, {"error": f"could not run node: {e}"}

    stdout = (res.stdout or "").strip()
    stderr = (res.stderr or "").strip()
    if res.returncode != 0:
        return 409, {"error": stderr or stdout or "unpin failed"}
    try:
        out = json.loads(stdout) if stdout else {}
    except ValueError:
        return 500, {"error": f"invalid JSON from unpin: {stdout[:300]}"}
    return jsonify(out), 200


@instances_bp.route("/api/pinned-lanes")
def api_pinned_lanes():
    """The pin records and where each pinned task is now (waiting / working / left)."""
    status, out = _run_pinned_lane_cli(["status"])
    return jsonify(out), status


@instances_bp.route("/api/instances/<instance_id>/recent-tasks")
def api_instance_recent_tasks(instance_id):
    """Last 10 tasks a given instance actually completed (2026-08-23, Workers tab:
    "When I click on a worker to expand it's information I'd like to see a list of the
    last 10 tasks it completed."). model_calls is the only place that ties a task_id to
    the instance that drafted it (see model-stats-db.js's own instance_id migration) --
    GROUP BY task_id since a task can carry several calls (retries/revisions) from the
    same instance. Only instance_id itself is trusted from that table (see
    _recent_task_ids_for_instance's own header for why its outcome column isn't) -- the
    real completedAt/outcome/model for each candidate come from the task's own current
    record via _find_task_record_anywhere, and only task_ids that resolved to an actual
    terminal state (done / archived / superseded, not still drafting/pending/blocked)
    count as "completed" here.

    reviewer (2026-08-24, Grimmethy: "add reviewer's reviewed tasks too"; rewritten
    2026-09-08 -- "Under reviewer they're all showing approved and 5 hours ago. I don't
    think it's updating properly") is a special case, not just the branch below with a
    different verdict word: review-task.js never calls recordCall for its own
    majorityVote() calls at all, only recordModelOutcome against the DRAFTER's own
    call_id -- so instance_id='reviewer' never matches a single row in this table at
    all, model_calls-based or not. Worse, root-caused live: an increasing share of real
    reviews are now DETERMINISTIC (deterministic-script-extract-approve,
    brain_dump_sort's deterministicReviewValidate, ...) and make no model call
    whatsoever -- confirmed directly against the real db, the single most recent
    outcome_stage='review' row genuinely was ~4.5 hours stale, because every review in
    that window happened to be one of these. _scan_recently_completed_tasks reads each
    task's own real history instead, which can't miss a review class that hasn't even
    been invented yet either. Includes both verdicts (approved AND blocked both count as
    "reviewed"), unlike the draft branch below which only counts approved as
    "completed"."""
    from app import _find_task_record_anywhere, _has_instance_id_column, _recent_task_ids_for_instance, _scan_recently_completed_tasks, model_stats_db_path, queue_dir
    if instance_id == "reviewer":
        rows, _ = _scan_recently_completed_tasks(10, reviewed_only=True)
        return jsonify({"tasks": [{"taskId": r["taskId"], "completedAt": r["completedAt"], "model": r["model"], "outcome": r["outcome"]} for r in rows]})
    qdir = queue_dir()
    db_path = model_stats_db_path()
    if not qdir or not db_path or not db_path.is_file():
        return jsonify({"tasks": []})
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        if not _has_instance_id_column(conn):
            return jsonify({"tasks": []})
        # Over-fetch: several of this instance's most recent calls can land on the same
        # task_id (retries), or on a task_id that's still in-flight rather than terminal
        # -- both get filtered out below, so 10 real candidates needs more than 10 raw
        # rows to draw from.
        candidate_ids = _recent_task_ids_for_instance(conn, instance_id, 60)
    finally:
        conn.close()
    results = []
    for tid in candidate_ids:
        rec, state = _find_task_record_anywhere(qdir, tid)
        if not rec or state not in ("done", "archived", "superseded"):
            continue
        history = rec.get("history") or []
        last = history[-1] if history and isinstance(history[-1], dict) else {}
        results.append({
            "taskId": tid,
            "completedAt": last.get("at"),
            "model": rec.get("draftModel"),
            "outcome": rec.get("terminalDisposition") or rec.get("status"),
        })
        if len(results) >= 10:
            break
    return jsonify({"tasks": results})


@instances_bp.route("/api/instances/<instance_id>/run-log")
def api_instance_run_log(instance_id):
    """Every real attempt this instance made to run a model, not just the ones that
    reached a reviewed/completed task state (2026-09-08, Grimmethy: "This looks like
    it's only showing fully completed tasks. I want to see a log of every time an agent
    is run and the outcome of that run."). recent-tasks (above) is deliberately
    'terminal task state only'; this is the raw call-level trail, merging:

      - every model_calls row this instance made (regardless of its own outcome column
        -- see _recent_task_ids_for_instance's own header for why that column alone
        under-reports), with 'pending'/'in-progress' shown instead of a blank outcome
        when the owning task hasn't resolved to a real terminal state yet;
      - every hard-failure (timeout/connection-refused/non-200) entry this instance
        logged, which never reaches model_calls at all -- local-client.js's call() only
        invokes recordCall on a response it actually got back, so an errored-out call
        never gets that far (see logHardFailureAudit's own header). This is exactly the
        class of run that was invisible before this route existed: worker-1's real
        state during the 2026-09-08 GPU-contention incident was dozens of back-to-back
        OLLAMA_TIMEOUTs that the terminal-state-only recent-tasks view had no way to
        show at all -- it just looked stale.
      - every chat session this instance ran (only when instance_id='chat'), surfaced
        as stage='chat' rows so the chat instance's own run log shows what it actually
        did. Worker instances never see chat rows -- the chat instance is a dedicated
        system instance, not a worker lane.

    Merged and sorted by timestamp, newest first."""
    from app import _find_task_record_anywhere, _has_instance_id_column, _read_pipeline_history_events, CHAT_STORAGE_DIR, instances_dir, model_stats_db_path, queue_dir
    limit = min(max(request.args.get("limit", 30, type=int) or 30, 1), 100)
    qdir = queue_dir()
    db_path = model_stats_db_path()
    runs = []
    if db_path and db_path.is_file():
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        try:
            if _has_instance_id_column(conn):
                rows = conn.execute("""
                    SELECT task_id, stage, model, started_at, outcome, latency_ms
                    FROM model_calls
                    WHERE instance_id = ?
                    ORDER BY started_at DESC
                    LIMIT ?
                """, (instance_id, limit * 2)).fetchall()
                for task_id, stage, model, started_at, outcome, latency_ms in rows:
                    resolved_outcome = outcome
                    if not resolved_outcome:
                        rec, state = (_find_task_record_anywhere(qdir, task_id) if qdir else (None, None))
                        if rec and state in ("done", "archived", "superseded"):
                            resolved_outcome = rec.get("terminalDisposition") or rec.get("status") or "resolved"
                        elif rec:
                            resolved_outcome = "in-progress"
                        else:
                            resolved_outcome = "pending"
                    runs.append({
                        "at": started_at, "taskId": task_id, "stage": stage, "model": model,
                        "kind": "call", "outcome": resolved_outcome, "latencyMs": latency_ms,
                    })
        finally:
            conn.close()
    for ev in _read_pipeline_history_events(instances_dir(), "hard-failure", instance_id=instance_id, limit=limit * 2):
        runs.append({
            "at": ev.get("at"), "taskId": ev.get("taskId"), "stage": ev.get("stage"),
            "model": ev.get("model"), "kind": "failed", "outcome": ev.get("code") or "error",
            "detail": ev.get("message"),
        })
    # Chat sessions (instance_id='chat'): surface each chat session as a run-log row so
    # the chat instance's own run log shows what it actually did, not just the
    # model_calls rows (which record_call writes per-turn but don't group per-session).
    # Worker instances never see chat rows -- the chat instance is a dedicated system
    # instance, not a worker lane, so filtering on instance_id='chat' keeps the Workers
    # tab clean.
    if instance_id == "chat":
        from datetime import datetime, timezone
        from pathlib import Path
        import chat_sessions
        storage_dir = CHAT_STORAGE_DIR if isinstance(CHAT_STORAGE_DIR, Path) else Path(CHAT_STORAGE_DIR)
        if storage_dir.is_dir():
            sessions_file = chat_sessions.chat_sessions_path(storage_dir)
            if sessions_file.is_file():
                try:
                    sessions = json.loads(sessions_file.read_text(encoding="utf-8"))
                except (OSError, json.JSONDecodeError):
                    sessions = {}
                for sid, session in sessions.items():
                    if session.get("status") not in ("active", "ended"):
                        continue
                    started_at = session.get("startedAt") or ""
                    ended_at = session.get("endedAt")
                    transcript = session.get("transcript") or []
                    turns_used = len(transcript)
                    duration_ms = None
                    if started_at and ended_at:
                        try:
                            start_dt = datetime.fromisoformat(started_at.replace("Z", "+00:00"))
                            end_dt = datetime.fromisoformat(ended_at.replace("Z", "+00:00"))
                            duration_ms = int((end_dt - start_dt).total_seconds() * 1000)
                        except (ValueError, TypeError):
                            pass
                    elif started_at:
                        try:
                            start_dt = datetime.fromisoformat(started_at.replace("Z", "+00:00"))
                            duration_ms = int((datetime.now(timezone.utc) - start_dt).total_seconds() * 1000)
                        except (ValueError, TypeError):
                            pass
                    title = None
                    for turn in transcript:
                        if turn.get("role") == "user" and turn.get("text"):
                            title = turn["text"][:100]
                            break
                    runs.append({
                        "at": started_at,
                        "taskId": sid,
                        "stage": "chat",
                        "model": session.get("model"),
                        "kind": "chat",
                        "outcome": "chat turn",
                        "session_id": sid,
                        "duration": duration_ms,
                        "turns_used": turns_used,
                        "title": title,
                    })
    runs.sort(key=lambda r: r.get("at") or "", reverse=True)
    return jsonify({"runs": runs[:limit]})


@instances_bp.route("/api/instances/<instance_id>/assignable-tasks")
def api_instance_assignable_tasks(instance_id):
    """Candidate list for the Workers tab's assign-task dropdown (2026-09-07, Grimmethy
    after live-testing the override below: "the only tasks I have access to, no matter
    the worker, are pipeline debrief tasks. The task I want, autodecomp, is in drafting.
    I need access to the full list of available jobs, they should however be whats
    available for that specific worker type"). queue/pending/ alone is too narrow a
    candidate pool -- the task an operator actually wants to reassign is usually already
    claimed by some other lane, sitting in ITS queue/drafting/<lane>/.

    Shells out to src/next-claimable-task.js's listAssignableTasks (via its
    --list-assignable CLI mode), the same way _arbiter_cancel_below already shells out
    to scripts/gpu-arbiter-cli.js: source resolution depends on the real registered
    task sources + config overrides and must never be re-derived in Python, where it could silently drift from the Node source of truth that
    local-worker.sh's actual claim loop uses."""
    from app import ENV_FILE_PATH, PACKAGE_ROOT, _queue_dir_for_project_label, _worker_lane_refusal, queue_dir, read_env_file
    refusal = _worker_lane_refusal(instance_id)
    if refusal:
        abort(404, description=refusal)
    project = request.args.get("project")
    qdir = _queue_dir_for_project_label(project) if project else queue_dir()
    if not qdir:
        return jsonify({"items": []})
    script = PACKAGE_ROOT / "src" / "next-claimable-task.js"
    if not script.is_file():
        return jsonify({"items": []})
    env = {**os.environ, **read_env_file(ENV_FILE_PATH)}

    def scan(qd, lane):
        cp = subprocess.run(
            ["node", str(script), "--list-assignable", str(qd), lane],
            capture_output=True, text=True, timeout=15, env=env,
        )
        return json.loads((cp.stdout or "[]").strip() or "[]")

    try:
        # One scan per (queue, lane) and one hub lookup per task, reused while the queue's own change signature is unchanged
        # (assignable_cache.py; task ...-1796124166626: the per-lane, per-poll rescans made the poll burst take ~15.8 s).
        import assignable_cache
        from app import _hub_label_index, get_hub_data_provider
        hub_data = get_hub_data_provider()
        index_box = []

        def hub_lookup(task_id):
            if not index_box:
                index_box.append(_hub_label_index(qdir))
            return hub_data.hub_info_for_task(task_id, index=index_box[0], qdir=qdir)

        signature = assignable_cache.queue_signature(qdir, extra_paths=(ENV_FILE_PATH,))
        items = assignable_cache.assignable_items(qdir, instance_id, signature, scan, hub_lookup)
    except Exception as e:  # noqa: BLE001 -- best-effort; an empty list is a safe fallback for a dropdown
        print(f"[assignable-tasks] failed for {instance_id} (non-fatal): {e}", file=sys.stderr, flush=True)
        items = []
    return jsonify({"items": items})


def _task_is_placed(qdir, task_id):
    """True when the task file is in queue/pending/ or in some worker lane's queue/drafting/<lane>/."""
    if (qdir / "pending" / f"{task_id}.json").is_file():
        return True
    try:
        lanes = [p for p in (qdir / "drafting").iterdir() if p.is_dir()]
    except OSError:
        return False
    return any((p / f"{task_id}.json").is_file() for p in lanes)


def _promote_adhoc_for_pin(qdir, task_id):
    """Pin on a task still in queue/adhoc/: run the existing mover, `node src/task-sources.js --promote-adhoc <taskId>`, in that project's environment
    (AGENT_MANAGER_PIPELINE_DIR, as _run_pinned_lane_cli sets it). Exit 0 means the task is now in pending/. Exit 1 means it stays in adhoc/: the
    refusal names the task's dependsOn ids (the mover gives no reason), and the file is never moved here. A mover that cannot run or times out is
    refused with its error. Every refusal aborts 409 with the reason, never a 404."""
    repo_root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
    env = {**os.environ, "AGENT_MANAGER_PIPELINE_DIR": str(qdir.parent)}
    try:
        res = subprocess.run(["node", os.path.join(repo_root, "src", "task-sources.js"), "--promote-adhoc", task_id],
                             capture_output=True, text=True, cwd=repo_root, env=env, timeout=60)
    except (OSError, subprocess.TimeoutExpired) as e:
        abort(409, description=f"'{task_id}' stays in adhoc/: the promotion mover could not run: {e}")
    if res.returncode == 0:
        return
    try:
        data = json.loads((qdir / "adhoc" / f"{task_id}.json").read_text(encoding="utf-8"))
        waits = [str(d) for d in (data.get("dependsOn") or [])]
    except (OSError, ValueError, AttributeError):
        waits = []
    if waits:
        abort(409, description=f"'{task_id}' stays in adhoc/: it waits for {', '.join(waits)}")
    detail = (res.stderr or res.stdout or "no output").strip()[:300]
    abort(409, description=f"'{task_id}' stays in adhoc/: the promotion mover refused it: {detail}")


def _restore_claim(claim, target):
    """Put the claimed copy back at target WITHOUT overwriting (os.link refuses to). 'stamped' when it went back; 'recreated' when something
    created target meanwhile, and then the claim is kept for a person (nothing is deleted)."""
    try:
        os.link(claim, target)
    except FileExistsError:
        return "recreated"
    claim.unlink()
    return "stamped"


def _stamp_pending_task(pending_path, mutate):
    """Edit a pending task record from a FRESH read, without ever recreating the file (src/node-claim.js stampFreshRecord pattern). The file is
    renamed aside first, so a copy read before a slow call is never written back over a file a lane has claimed meanwhile. Returns 'stamped',
    'moved' (the file is no longer in pending/; nothing written) or 'recreated' (a file appeared at the path meanwhile; the claim is kept)."""
    claim = pending_path.with_name(pending_path.name + ".assigning")
    try:
        os.rename(pending_path, claim)
    except FileNotFoundError:
        return "moved"
    try:
        data = json.loads(claim.read_text(encoding="utf-8"))
        mutate(data)
        claim.write_text(json.dumps(data, indent=2), encoding="utf-8")
    except (OSError, ValueError):
        _restore_claim(claim, pending_path)
        raise
    return _restore_claim(claim, pending_path)


def _note_assign_refused(qdir, task_id, instance_id, refusal):
    """The assign-refused history line on the pending copy (no kill, no stamp). 'moved' when the task is no longer in pending/."""
    pending_path = qdir / "pending" / f"{task_id}.json"
    if not pending_path.is_file():
        return "moved"

    def add(data):
        data.setdefault("history", []).append({
            "stage": "assign-refused", "at": datetime.now(timezone.utc).isoformat(),
            "detail": f"not assigned to {instance_id}: {refusal}",
        })

    return _stamp_pending_task(pending_path, add)


@instances_bp.route("/api/instances/<instance_id>/assign-task", methods=["POST"])
def api_instance_assign_task(instance_id):
    """Operator override: pin a specific pending task to a specific worker lane,
    bypassing the normal priority/reasoningTier claim ranking (src/next-claimable-
    task.js), and preempt whatever that lane is doing right now so it picks the pinned
    task up next (2026-09-06, Workers tab, Grimmethy: "I need to be able to select the
    task I want each worker to run... this should override the automated system...
    whatever is being worked on should save its current state to the task log and then
    cancel itself as soon as possible"). "Save current state" is already true
    continuously (the Node persist hook flushes the whole task JSON to disk on every
    history event, see task-history.js) -- what this route adds is a labeled
    operator-preempted history event explaining WHY the in-flight task stopped, instead
    of it looking like an unexplained infra failure next time someone reads its history.

    Scoped to worker-* lanes only (the ones that actually claim from queue/pending/ via
    local-worker.sh) -- 'reviewer' and 'watchdog' don't run drafts, so pinning a task to
    either would be a no-op that just silently confuses the operator.

    The task doesn't have to already be in pending/ -- per 2026-09-07 feedback ("The
    task I want, autodecomp, is in drafting"), _relocate_task_to_pending() also finds a
    task already claimed by some OTHER lane (killing it if it's actively in-flight there,
    or just relocating it if it's merely sitting in that lane's own drafting/ backlog)
    and moves it into pending/ first, so everything below operates on it the same way
    either way."""
    from app import _kill_and_requeue_instance, _queue_dir_for_project_label, _relocate_task_to_pending, _worker_lane_refusal, instances_dir, queue_dir, read_json_safe
    # Checked before any relocate/kill: an opted-out heartbeat (assignable: false) is refused here, so its process is never killed.
    refusal = _worker_lane_refusal(instance_id)
    if refusal:
        abort(404, description=refusal)

    body = request.get_json(silent=True) or {}
    task_id = body.get("taskId")
    if not task_id:
        abort(400, description="taskId is required")

    project = body.get("project")
    qdir = _queue_dir_for_project_label(project) if project else queue_dir()
    if not qdir:
        abort(404)
    if (qdir / "drafting" / instance_id / f"{task_id}.json").is_file():
        return jsonify({"id": task_id, "pinnedTo": instance_id, "preempted": False})

    # The check runs BEFORE the relocate and the kill below (src/pinned-lane.js assignRunningLane, checkOnly): a pin that will be refused
    # stops nothing -- no relocate, no kill, no write.
    if not _task_is_placed(qdir, task_id):
        if not (qdir / "adhoc" / f"{task_id}.json").is_file():
            abort(404, description=f"'{task_id}' was not found in pending/ or any worker's drafting/")
        # A task still in adhoc/ is promoted to pending/ by the existing mover (the call scripts/local-worker.sh makes for a dispatch offer).
        _promote_adhoc_for_pin(qdir, task_id)
        if not _task_is_placed(qdir, task_id):
            abort(404, description=f"'{task_id}' was not found in pending/ or any worker's drafting/")
    status, res = _run_pinned_lane_cli(["assign", task_id, instance_id, "--pipeline-dir", str(qdir.parent), "--check"])
    if status != 200:
        refusal = res.get("error") or "refused"
        _note_assign_refused(qdir, task_id, instance_id, refusal)
        return jsonify({"error": refusal}), 409

    relocated = _relocate_task_to_pending(qdir, task_id, instance_id)
    if relocated["already_here"]:
        # Operator "reassigned" a task to the lane already running/queuing it -- nothing
        # to preempt, nothing to relocate, matching the existing already-running guard's
        # spirit below for the plain-pending case.
        return jsonify({"id": task_id, "pinnedTo": instance_id, "preempted": False})
    if not relocated["found"]:
        abort(404, description=f"'{task_id}' was not found in pending/ or any worker's drafting/")

    pending_path = qdir / "pending" / f"{task_id}.json"
    if not pending_path.is_file():
        abort(404, description=f"'{task_id}' is not in queue/pending/ -- it may already have been claimed")

    # The pin record (src/pinned-lane.js assignRunningLane). A refusal here is a race since the check above; the stamp below is written only to a
    # FRESH read of the file still in pending/, and never recreates it.
    status, res = _run_pinned_lane_cli(["assign", task_id, instance_id, "--pipeline-dir", str(qdir.parent)])
    if status != 200:
        refusal = res.get("error") or "refused"
        _note_assign_refused(qdir, task_id, instance_id, refusal)
        return jsonify({"error": refusal}), 409

    def stamp(data):
        data["pinnedWorker"] = instance_id
        data.setdefault("history", []).append({
            "stage": "operator-assigned", "at": datetime.now(timezone.utc).isoformat(),
            "detail": f"pinned to {instance_id} by operator override",
        })

    try:
        outcome = _stamp_pending_task(pending_path, stamp)
    except (OSError, ValueError):
        abort(500, description="could not read the task file")
    if outcome == "recreated":
        abort(409, description=f"'{task_id}' was put back in queue/pending/ during the assign; the stamped copy is kept as {task_id}.json.assigning -- nothing was deleted")

    inst_dir = instances_dir()
    hb = (read_json_safe(inst_dir / f"{instance_id}.json") if inst_dir else None) or {}
    preempted = False
    current_task_id = hb.get("currentTaskId")
    if current_task_id and current_task_id != task_id:
        result = _kill_and_requeue_instance(
            instance_id, f"cancelled by operator -- worker reassigned to {task_id}")
        preempted = result["killed"]

    out = {"id": task_id, "pinnedTo": instance_id, "preempted": preempted}
    if outcome == "moved":
        out["note"] = "task moved during assign; note skipped"
    return jsonify(out)


@instances_bp.route("/api/instances/<instance_id>/stop-task", methods=["POST"])
def api_instance_stop_task(instance_id):
    """Operator stop (2026-12-20, owner: "We need you to be able to kill a task in progress... precedent in the chat plugin which
    force kills a GPU process"): kill the lane's in-flight model child and put its task back, with no replacement task named (assign-task
    is the only other way to stop one). Body, all optional: taskId (must equal the lane's current task, else 409), archive (true: archive the
    task through the archive route's own code AFTER the kill), reason (written on the history line and the archive reason), dependents
    ('release'|'keep', passed to the archive).

    Worker lanes go through the same _worker_lane_refusal as assign-task (an assignable:false heartbeat is refused, so its process is never
    killed); the reviewer lane is also stoppable here (its task stays in review/ and is re-reviewed; an archive of it is refused by the
    archive route while the lane's heartbeat still claims it). Any other id -> 404. An idle lane answers killed false with a message."""
    from app import _kill_and_requeue_instance, _worker_lane_refusal, instances_dir, read_json_safe
    if instance_id == "reviewer":
        inst_dir = instances_dir()
        if not (inst_dir and (inst_dir / "reviewer.json").is_file()):
            abort(404, description="'reviewer' is not running (no heartbeat)")
    else:
        refusal = _worker_lane_refusal(instance_id)
        if refusal:
            abort(404, description=refusal)

    body = request.get_json(silent=True) or {}
    want_task = body.get("taskId")
    archive = body.get("archive")
    if archive is not None and not isinstance(archive, bool):
        abort(400, description="archive must be true or false")
    reason = body.get("reason")
    if reason is not None and not isinstance(reason, str):
        abort(400, description="reason must be text")
    reason = (reason or "").strip()

    inst_dir = instances_dir()
    hb = (read_json_safe(inst_dir / f"{instance_id}.json") if inst_dir else None) or {}
    current = hb.get("currentTaskId")
    if want_task and want_task != current:
        return jsonify({"killed": False, "taskId": current, "archived": False,
                        "message": f"'{instance_id}' is running {current or 'nothing'}, not '{want_task}' -- nothing was stopped"}), 409

    note = f"stopped by operator on {instance_id}" + (f" -- {reason}" if reason else "") + " (no retry counted)"
    result = _kill_and_requeue_instance(instance_id, note, stage="operator-stopped")
    out = {"killed": result["killed"], "taskId": result["taskId"], "lane": instance_id, "archived": False}
    if not result["killed"]:
        out["message"] = (f"'{instance_id}' has no model call in flight to stop"
                          + (f" (it holds {result['taskId']} between passes)" if result["taskId"] else " (it is idle)"))
        return jsonify(out)
    out["message"] = f"stopped {result['taskId'] or 'the in-flight call'} on {instance_id}; the task is back in the queue"
    if archive and result["taskId"]:
        from flask import current_app
        from routes.task import api_task_archive
        archive_body = {"reason": reason or f"stopped and archived by operator on {instance_id}"}
        if body.get("dependents") is not None:
            archive_body["dependents"] = body["dependents"]
        with current_app.test_request_context(f"/api/task/pending/{result['taskId']}/archive", method="POST", json=archive_body):
            resp = api_task_archive("pending", result["taskId"])
        resp, status = (resp if isinstance(resp, tuple) else (resp, 200))
        info = resp.get_json(silent=True) or {}
        out["archived"] = status == 200 and bool(info.get("archived"))
        out["archive"] = info
        out["message"] += ("; archived" if out["archived"] else f"; NOT archived: {info.get('error') or status}")
    return jsonify(out)


@instances_bp.route("/api/instances/<instance_id>/pin-lane", methods=["POST"])
def api_instance_pin_lane(instance_id):
    """Pin a task to a worker lane: the lane's gateway and switch go on for that one
    task (src/pinned-lane.js). Body {\"taskId\"}. 400 with reason when the lane is
    already pinned (nothing was changed). 404 when the lane is opted out or unknown.
    200 with {\"lane\", \"pinStatus\"} on success."""
    from app import _worker_lane_refusal, instances_dir, read_json_safe
    # Refusal check before any write: an opted-out heartbeat is refused here so its
    # process is never touched.
    refusal = _worker_lane_refusal(instance_id)
    if refusal:
        abort(404, description=refusal)

    body = request.get_json(silent=True) or {}
    task_id = body.get("taskId")
    if not task_id:
        abort(400, description="taskId is required")

    inst_dir = instances_dir()
    if not inst_dir or not inst_dir.is_dir():
        abort(404, description=f"'{instance_id}' is not a known instance")
    hb_path = inst_dir / f"{instance_id}.json"
    if not hb_path.is_file():
        abort(404, description=f"'{instance_id}' is not a known instance")

    hb = read_json_safe(hb_path)
    if hb is None:
        hb = {}
    existing_pin = hb.get("pinnedTaskId")
    if existing_pin:
        abort(400, description=f"lane is already pinned to '{existing_pin}'")

    hb["pinnedTaskId"] = task_id
    inst_dir.mkdir(parents=True, exist_ok=True)
    hb_path.write_text(json.dumps(hb, indent=2), encoding="utf-8")

    return jsonify({"lane": instance_id, "pinStatus": "pinned"})


@instances_bp.route("/api/instances/<instance_id>/unpin-lane", methods=["POST"])
def api_instance_unpin_lane(instance_id):
    """Clear the pin on a worker lane. 404 when the lane is unknown (not in instances
    dir). 200 with {\"lane\", \"pinStatus\"} on success; idempotent when the lane is
    already unpinned."""
    from app import instances_dir, read_json_safe
    inst_dir = instances_dir()
    if not inst_dir:
        abort(404, description=f"'{instance_id}' is not a known instance")
    if not inst_dir.is_dir():
        abort(404, description=f"'{instance_id}' is not a known instance")
    hb_path = inst_dir / f"{instance_id}.json"
    if not hb_path.is_file():
        abort(404, description=f"'{instance_id}' is not a known instance")

    hb = read_json_safe(hb_path)
    if hb is None:
        hb = {}
    was_pinned = bool(hb.get("pinnedTaskId"))
    hb.pop("pinnedTaskId", None)
    hb_path.write_text(json.dumps(hb, indent=2), encoding="utf-8")

    return jsonify({"lane": instance_id, "pinStatus": "unpinned"})
