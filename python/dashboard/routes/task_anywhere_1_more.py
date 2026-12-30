from flask import Blueprint, abort, jsonify, request, session

from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
from repeat_hold import STATES as HOLD_STATES, repeat_hold_for

# The app.py helpers these views call (QUEUE_STATES, _call_discuss, _files_touched_for, _find_live_task_file, _incoming_task_links, _outgoing_task_links, _resolve_discuss_session, _resolve_under_second_brain, _task_cost_summary, _task_input_summary, _work_log_for, queue_dir, read_brain_dump_entries, read_json_safe, second_brain_dir, write_brain_dump_entries) are
# imported lazily inside each view: app.py imports THIS module to register the
# blueprint, so a top-level `from app import ...` is a circular import that only
# fails when app.py is the entrypoint (how the dashboard runs). By the time a view
# runs, app.py is fully initialised and the import is just a dict lookup. (Same
# pattern as routes/concepts.py, routes/second_brain.py, routes/reports.py.)

task_anywhere_1_more_bp = Blueprint("task-anywhere-1-more-bp", __name__)

# The needs-clarification reasons handled as a design decision: loaded once at import from src/nc-reasons.json, the committed export of
# DESIGN_DECISION_REASONS in src/nc-reasons.js (regenerate command is documented there; src/nc-reasons.test.js catches drift).
# <repo>/python/dashboard/routes/this_file.py -> parents[3] is the repo root.
_NC_REASONS_JSON = Path(__file__).resolve().parents[3] / "src" / "nc-reasons.json"
with open(_NC_REASONS_JSON, encoding="utf-8") as _f:
    NC_DESIGN_DECISION_REASONS = tuple(json.load(_f))

def _find_task_in_queue(qdir, task_id):
    """(task record, state it was found in) for <task_id> in ONE queue directory, or (None, None). Order: drafting/ (any lane) first, then every
    QUEUE_STATES folder, then adhoc/ and the archives (a job-log row can point at a task that was archived or lives in adhoc/)."""
    from app import QUEUE_STATES, read_json_safe
    drafting_root = qdir / "drafting"
    if drafting_root.is_dir():
        for candidate in drafting_root.rglob(f"{task_id}.json"):
            data = read_json_safe(candidate)
            if data:
                return data, "drafting"
    for state in QUEUE_STATES:
        data = read_json_safe(qdir / state / f"{task_id}.json")
        if data:
            return data, state
    data = read_json_safe(qdir / "adhoc" / f"{task_id}.json")
    if data:
        return data, "adhoc"
    data = read_json_safe(qdir / "done" / "_archived_no_action" / f"{task_id}.json")
    if data:
        return data, "archived"
    dated_archive_root = qdir / "done" / "_archived"
    if dated_archive_root.is_dir():
        for month_dir in sorted(dated_archive_root.iterdir(), reverse=True):
            if not month_dir.is_dir():
                continue
            data = read_json_safe(month_dir / f"{task_id}.json")
            if data:
                return data, "archived"
    return None, None


@task_anywhere_1_more_bp.route("/api/task-anywhere/<task_id>")
def api_task_anywhere(task_id):
    """Workers tab click-through: an instance's currentTaskId doesn't say which queue
    state to look in (a worker's is in drafting/, review-runner's is in review/,
    apply-runner's is in approved/) -- rather than hardcode that mapping (fragile if a
    new instance type is added later), just search drafting first (the common case for
    an actively 'working' instance), then every other state in order.

    Which project: ?project=<registered repoRoot> looks only in THAT project's queue (same resolve_scope the premium route uses; an unknown project is 404,
    never a fallback). With no project the active project's queue is searched first, then every other registered project's queue, in registry order, so a
    task of agent-manager-pipeline-ops opens from the card. The answer carries `_project` ({label, repoRoot}) for the project it was found in. A task id
    found nowhere answers 404 with the list of queues searched."""
    from app import _files_touched_for, _incoming_task_links, _outgoing_task_links, _task_cost_summary, _task_input_summary, _work_log_for, get_active_repo_root, queue_dir
    import branch_projects
    active_root = get_active_repo_root()
    asked = request.args.get("project")
    try:
        scope = branch_projects.resolve_scope(asked, active_root)
    except LookupError as e:
        abort(404, description=str(e))
    active_qdir = queue_dir()
    active_label = {"label": Path(active_root).name if active_root else "active", "repoRoot": str(active_root) if active_root else None}
    if scope:
        candidates = [({"label": scope["label"], "repoRoot": scope["repoRoot"]}, scope["qdir"])]
    else:
        candidates = [(active_label, active_qdir)] if active_qdir else []
        if not asked:
            for p in branch_projects.registered_projects(active_root):
                if p.get("active"):   # registered_projects flags the active project by real path; it was searched first
                    continue
                candidates.append(({"label": p["label"], "repoRoot": p["repoRoot"]}, Path(p["pipelineDir"]) / "queue"))
    for project, qdir in candidates:
        data, found_state = _find_task_in_queue(qdir, task_id)
        if data:
            return jsonify({**data, "_foundState": found_state, "_repeatHold": repeat_hold_for(task_id, data) if found_state in HOLD_STATES else None, "_project": project, "_costSummary": _task_cost_summary(task_id), "_filesTouched": _files_touched_for(data), "_requestInput": _task_input_summary(data), "_workLog": _work_log_for(task_id), "_incomingLinks": _incoming_task_links(task_id), "_outgoingLinks": _outgoing_task_links(task_id)})
    abort(404, description=f"task {task_id} not found in any queue state; searched: " + (", ".join(str(q) for _, q in candidates) or "no queue"))


def _registered_pipeline_adhoc_dirs():
    """Each registered pipeline's queue/adhoc directory, in registry order. Reads the registry on every call (no cache)."""
    import branch_projects
    from app import get_active_repo_root
    from pathlib import Path
    out = []
    for p in branch_projects.registered_projects(get_active_repo_root()):
        pipeline_root = p.get("pipelineDir") or p.get("repoRoot")
        if pipeline_root:
            out.append(Path(pipeline_root) / "queue" / "adhoc")
    return out


@task_anywhere_1_more_bp.route("/api/task-anywhere/<task_id>/premium-priority", methods=["POST"])
def api_task_set_premium_priority(task_id):
    """Persistent, cross-retry claim-priority override (2026-09-07, Grimmethy: "I'll need
    a way in app to be able to set that premium priority slot for any specific task. I am
    getting tired of manually selecting it for the worker queue every pass.").

    Sets/clears task.premiumPriority -- next-claimable-task.js's effectivePriority() sorts
    a premiumPriority task ahead of EVERY other pending item regardless of source, and
    (unlike the Workers tab's assign-task pinnedWorker, which local-draft.js deletes the
    instant the task is claimed -- a deliberate one-shot override) this is never
    auto-cleared: it survives every retry/requeue cycle until the operator turns it off
    here again, or the task reaches a terminal state and stops being read by claim
    ranking at all. This is what actually closes "manually selecting it every pass" --
    pinnedWorker is still the right tool for "run THIS on THAT lane right now"; this is
    for "keep this at the front of the queue no matter which lane gets to it next."

    Pass ?project=<repoRoot> (or "project" in the body) to flag a task in another registered
    project's queue; the default is the active project. With no project given, a task not found in the active queue is searched for in each registered pipeline's queue/adhoc, in order, and the first match is used.

    Works on a task wherever it currently sits (pending, blocked, needs-clarification,
    drafting, adhoc, ...) -- an operator flagging a task that's mid-retry-cycle (like the
    file-decompose move this feature was built for, which was cycling blocked <-> pending
    for hours) needs to be able to set this BEFORE it's back in pending/, not only once
    it happens to be there. Body: {"enabled": true|false} defaults to true when the body has no field at all; "premium" is accepted as the same field; any other field is refused with 400.

    Provenance (display only, claim order never reads it): setting records premiumSetBy
    ("operator-ui" by default; the body may say "by": "operator-bulk") and premiumSetAt (ISO)
    and drops any stale premiumClearedAt/By; clearing records premiumClearedAt/By and keeps
    the last premiumSetBy/At. There is no bulk-premium route on master yet: when one lands it
    must post here with "by": "operator-bulk"."""
    from app import _find_live_task_file, get_active_repo_root, queue_dir, read_json_safe
    body = request.get_json(silent=True) or {}
    unknown = sorted(k for k in body if k not in ("enabled", "premium", "by", "project"))
    if unknown:
        abort(400, description='unknown field(s) %s; the body takes "enabled" (or its alias "premium"), "by" and "project"' % ", ".join(unknown))
    # Only a body with NO field at all reads as the documented default (turn premium on). A body with a field the route does not know, or a wrong field
    # name (before the alias existed {"premium": false} switched premium ON), is refused instead of silently reading the default.
    enabled = body["enabled"] if "enabled" in body else body.get("premium", True)
    if not isinstance(enabled, bool) or ("premium" in body and "enabled" in body and body["premium"] is not body["enabled"]):
        abort(400, description='"enabled" must be a JSON boolean (and "premium", when also sent, must say the same)')
    by = body.get("by", "operator-ui")
    if by not in ("operator-ui", "operator-bulk"):
        abort(400, description='"by" must be "operator-ui" or "operator-bulk"')

    # Optional project (a registered repoRoot, query or body): look only in THAT project's queue. Absent = the active project, as before; unknown = 404, never a fallback.
    import branch_projects
    try:
        scope = branch_projects.resolve_scope(request.args.get("project") or body.get("project"), get_active_repo_root())
    except LookupError as e:
        abort(404, description=str(e))
    qdir = scope["qdir"] if scope else queue_dir()
    if not qdir:
        abort(404)
    target = _find_live_task_file(qdir, task_id)
    searched = [str(qdir)]
    if not target and not (request.args.get("project") or body.get("project")):
        for adhoc_dir in _registered_pipeline_adhoc_dirs():
            searched.append(str(adhoc_dir))
            candidate = adhoc_dir / f"{task_id}.json"
            if candidate.is_file():
                target = candidate
                break
    if not target:
        abort(404, description=f"'{task_id}' not found in any live queue state; searched: " + ", ".join(searched))

    data = read_json_safe(target)
    if not data:
        abort(500, description="could not read the task file")

    now_iso = datetime.now(timezone.utc).isoformat()
    if enabled:
        data["premiumPriority"] = True
        data["premiumSetBy"] = by
        data["premiumSetAt"] = now_iso
        data.pop("premiumClearedAt", None)
        data.pop("premiumClearedBy", None)
    else:
        data.pop("premiumPriority", None)
        data["premiumClearedAt"] = now_iso
        data["premiumClearedBy"] = by
    data.setdefault("history", []).append({
        "stage": "advisory", "at": now_iso,
        "detail": f"premium priority {'set' if enabled else 'cleared'} by operator override ({by})",
    })
    target.write_text(json.dumps(data, indent=2), encoding="utf-8")
    return jsonify({"id": task_id, "premiumPriority": enabled})


# Link kinds a worker may record between two task records (owner order 2026-11-06: a fix filed for a needs-work branch must be traceable from BOTH records).
TASK_LINK_KINDS = ("replaced-by", "replaces", "repaired-by", "repairs", "redrafted-as", "cherry-picked-by")


@task_anywhere_1_more_bp.route("/api/task-anywhere/<task_id>/link", methods=["POST"])
def api_task_link(task_id):
    """Record a typed link from this task's record to another task (and its branch), wherever the record sits (any queue state, done included).

    Body: {"kind": one of TASK_LINK_KINDS, "taskId": "<the other task's id>", "branch": "<its branch, optional>", "by": "<who, optional>", "note": "<short, optional>"}.
    Appends {kind, taskId, branch, by, note, at} to the record's `links` list and one history event, in place. Idempotent: the same (kind, taskId) is never added twice and the
    call answers 200 with added=false. The Needs-Work worker calls it on the OLD task when it files a replacement/repair/redraft and on the NEW task for the reverse link, so the
    two records can be followed in both directions (before this the only link was the worker's own registry file). Pass ?project=<repoRoot> to reach another registered project's queue."""
    from app import _find_live_task_file, get_active_repo_root, queue_dir, read_json_safe
    body = request.get_json(silent=True) or {}
    kind = body.get("kind")
    other = body.get("taskId")
    if kind not in TASK_LINK_KINDS:
        abort(400, description=f'"kind" must be one of: {", ".join(TASK_LINK_KINDS)}')
    if not isinstance(other, str) or not other.strip() or "/" in other or other.strip() == task_id:
        abort(400, description='"taskId" must be the id of a different task')
    branch = body.get("branch")
    if branch is not None and (not isinstance(branch, str) or len(branch) > 300):
        abort(400, description='"branch" must be a short string')
    by = str(body.get("by") or "operator")[:60]
    note = str(body.get("note") or "")[:300]

    import branch_projects
    try:
        scope = branch_projects.resolve_scope(request.args.get("project") or body.get("project"), get_active_repo_root())
    except LookupError as e:
        abort(404, description=str(e))
    qdir = scope["qdir"] if scope else queue_dir()
    if not qdir:
        abort(404)
    target = _find_live_task_file(qdir, task_id)
    if not target:
        abort(404, description=f"'{task_id}' not found in any queue state")
    data = read_json_safe(target)
    if not data:
        abort(500, description="could not read the task file")

    links = data.get("links")
    if not isinstance(links, list):
        links = []
    other = other.strip()
    if any(isinstance(l, dict) and l.get("kind") == kind and l.get("taskId") == other for l in links):
        return jsonify({"id": task_id, "added": False, "links": links})
    now_iso = datetime.now(timezone.utc).isoformat()
    entry = {"kind": kind, "taskId": other, "at": now_iso, "by": by}
    if branch:
        entry["branch"] = branch
    if note:
        entry["note"] = note
    links.append(entry)
    data["links"] = links
    data.setdefault("history", []).append({
        "stage": "advisory", "at": now_iso,
        "detail": f"linked: {kind} {other}" + (f" ({branch})" if branch else "") + f" by {by}",
    })
    target.write_text(json.dumps(data, indent=2), encoding="utf-8")
    return jsonify({"id": task_id, "added": True, "links": links})


@task_anywhere_1_more_bp.route("/api/task-anywhere/<task_id>/depends-on", methods=["POST"])
def api_task_depends_on(task_id):
    """Add or remove a task ID from this task's `dependsOn` list (a list of strings on the
    record, not a link kind). Body: {"taskId": "<id to add/remove>", "remove": true|false
    (optional)}.

    Idempotent: adding an already-present ID does nothing (answers 200, dependsOn unchanged);
    removing an absent ID does nothing. Pass ?project=<repoRoot> to reach another registered
    project's queue. Refuses self-reference (taskId == task_id) and unknown target taskIds
    with a 4xx and a message."""
    from app import _find_live_task_file, get_active_repo_root, queue_dir, read_json_safe
    body = request.get_json(silent=True) or {}
    other = body.get("taskId")
    if not isinstance(other, str) or not other.strip():
        abort(400, description='"taskId" is required')
    other = other.strip()
    if other == task_id:
        abort(400, description='"taskId" must not be the same as the source task')

    remove = bool(body.get("remove", False))

    import branch_projects
    try:
        scope = branch_projects.resolve_scope(request.args.get("project") or body.get("project"), get_active_repo_root())
    except LookupError as e:
        abort(404, description=str(e))
    qdir = scope["qdir"] if scope else queue_dir()
    if not qdir:
        abort(404)
    target = _find_live_task_file(qdir, task_id)
    if not target:
        abort(404, description=f"'{task_id}' not found in any queue state")
    data = read_json_safe(target)
    if not data:
        abort(500, description="could not read the task file")

    # Membership in this task's own dependsOn decides whether the other record must still exist.
    # Removing an id that is listed needs no record for it (an archived or done step has none),
    # so it is always allowed. Adding an id, or removing an id that is not listed, still needs the record.
    listed = data.get("dependsOn")
    listed = listed if isinstance(listed, list) else []
    in_list = other in [str(d).strip() for d in listed]
    if not (remove and in_list):
        other_target = _find_live_task_file(qdir, other)
        if not other_target:
            abort(400, description=f"task '{other}' not found")
    if remove and not in_list:
        # Removing an absent id changes nothing: no edit and no history line.
        return jsonify({"id": task_id, "dependsOn": listed})

    # The one dependsOn edit (dependency_move.edit_depends_on): the re-file move on archive / hub retire makes the same edit.
    from dependency_move import edit_depends_on
    depends_on = edit_depends_on(target, data, remove=[other] if remove else [], add=[] if remove else [other],
                                 detail=f"removed dependsOn {other}" if remove else f"added depends-on: {other}")
    return jsonify({"id": task_id, "dependsOn": depends_on})


@task_anywhere_1_more_bp.route("/api/task-anywhere/<task_id>/hub-priority", methods=["POST"])
def api_task_set_hub_priority(task_id):
    """Operator-set priority for a coordinating HUB (2026-09-09, Grimmethy: "I'd like the
    hubs to be sortable ... by priority. Priority tagging for hubs doesn't exist yet ...
    The highest priority hub should always be worked on next until it is either ready to
    merge or gets blocked").

    Body: {"priority": <int>} to rank it (LOWER = more urgent), or {"priority": null} to
    clear the ranking. Writes `hubPriority` onto the hub's own JSON. It is never
    auto-cleared -- it survives every coordinator-sweep reconcile, same discipline as
    `premiumPriority`. src/hub-priority.js reads this field on BOTH the Hub Tasks tab's
    default sort and the worker claim order for the hub's children, so ranking a hub here
    actually changes what gets worked next, not just how the list looks.

    Only meaningful on a coordinating task; a non-hub target is rejected so a stray call
    can't stamp the field somewhere it will never be read."""
    from app import queue_dir, read_json_safe
    body = request.get_json(silent=True) or {}
    raw = body.get("priority", None)
    if raw is None or raw == "":
        priority = None
    else:
        try:
            priority = int(raw)
        except (TypeError, ValueError):
            abort(400, description="priority must be an integer or null")

    qdir = queue_dir()
    if not qdir:
        abort(404)
    target = qdir / "coordinating" / f"{task_id}.json"
    if not target.is_file():
        abort(404, description=f"'{task_id}' is not a coordinating hub -- hub priority only applies there")

    data = read_json_safe(target)
    if not data:
        abort(500, description="could not read the hub file")

    if priority is None:
        data.pop("hubPriority", None)
    else:
        data["hubPriority"] = priority
    data.setdefault("history", []).append({
        "stage": "advisory", "at": datetime.now(timezone.utc).isoformat(),
        "detail": (f"hub priority set to {priority} by operator override"
                   if priority is not None else "hub priority cleared by operator override"),
    })
    target.write_text(json.dumps(data, indent=2), encoding="utf-8")
    return jsonify({"id": task_id, "hubPriority": priority})


@task_anywhere_1_more_bp.route("/api/discuss/<session_id>/message", methods=["POST"])
def api_discuss_message(session_id):
    from app import _call_discuss, _resolve_discuss_session
    kind, storage_dir, existing = _resolve_discuss_session(session_id)
    if not storage_dir:
        abort(404)
    body = request.get_json(silent=True) or {}
    message = (body.get("message") or "").strip()
    if not message:
        abort(400, description="message is required")
    from discuss_sessions import send_message
    session = _call_discuss(send_message, storage_dir, session_id, message)
    if not session:
        abort(404)
    return jsonify(session)


@task_anywhere_1_more_bp.route("/api/discuss/<session_id>", methods=["GET"])
def api_discuss_get(session_id):
    from app import _resolve_discuss_session
    kind, storage_dir, session = _resolve_discuss_session(session_id)
    if not session:
        abort(404)
    return jsonify(session)


@task_anywhere_1_more_bp.route("/api/discuss/<session_id>/end", methods=["POST"])
def api_discuss_end(session_id):
    """Ends the conversation and, if it produced a real summary, applies it to whatever
    it was discussing:
    - brain-dump entry: appended to rawText, reusing PUT /api/brain-dump/<id>'s own
      sorted->captured reset logic (a discussion that adds real context is exactly the
      kind of text change that should make a stale prior sort get re-evaluated).
    - vault note: appended as a "## Discuss session -- <date>" section, same convention
      grill_sessions.py's enrich_note() already uses for Grill Me/Grill With Docs.
    - held queue/needs-clarification/ task: appended to promptContext.rawText, AND
      reopened for another path_prefetch_resolve attempt (suggestionAttempted cleared,
      any stale suggestion dropped) -- per the actual ask: discussing a held task should
      leave you with a real shot at an automatic resolution, not just more text sitting
      next to the same manual picker you started with.
    discuss_sessions.py deliberately never touches any of these data stores itself --
    this is the one place that happens, same division of responsibility as every other
    mutation of any of them in this file."""
    from app import _call_discuss, _resolve_discuss_session, _resolve_under_second_brain, queue_dir, read_brain_dump_entries, read_json_safe, second_brain_dir, write_brain_dump_entries
    kind, storage_dir, existing = _resolve_discuss_session(session_id)
    if not storage_dir:
        abort(404)
    from discuss_sessions import end_session
    session = _call_discuss(end_session, storage_dir, session_id)
    if not session:
        abort(404)

    entry = None
    note_updated = False
    held_task = None
    summary = (session.get("summary") or "").strip()
    if summary and kind == "brain-dump":
        entries = read_brain_dump_entries()
        entry = next((e for e in entries if e.get("id") == session["subjectId"]), None)
        if entry:
            stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d")
            entry["rawText"] = f"{entry['rawText']}\n\n[Discussed {stamp}]: {summary}"
            if entry.get("status") == "sorted":
                entry["status"] = "captured"
                entry.pop("sort", None)
            entry["editedAt"] = datetime.now(timezone.utc).isoformat()
            write_brain_dump_entries(entries)
    elif summary and kind == "second-brain":
        root = second_brain_dir()
        if root:
            note_path = _resolve_under_second_brain(root.resolve(), session["subjectId"])
            if note_path.is_file():
                stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d")
                entry_text = f"\n\n## Discuss session -- {stamp}\n\n{summary}\n"
                note_path.write_text(note_path.read_text(encoding="utf-8") + entry_text, encoding="utf-8")
                note_updated = True
    elif summary and kind == "needs-clarification":
        qdir = queue_dir()
        if qdir:
            held_path = qdir / "needs-clarification" / f"{session['subjectId']}.json"
            held_task = read_json_safe(held_path)
            if held_task:
                stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d")
                ctx = held_task.setdefault("promptContext", {})
                ctx["rawText"] = f"{ctx.get('rawText', '')}\n\n[Discussed {stamp}]: {summary}"
                nc = held_task.setdefault("needsClarification", {})
                if nc.get("reason") in NC_DESIGN_DECISION_REASONS:
                    # 2026-08-24 (adhoc-agentic-draft.js's RESOLUTION: needs-human-
                    # decision): a real product/design question, not path_prefetch_
                    # resolve's ambiguous-file-path picker -- this task never had
                    # suggested/suggestionAttempted/highReasoningAttempted/attempt in the
                    # first place, so touching those fields would just fabricate a shape
                    # nothing else here ever wrote. The discussion is already folded into
                    # promptContext.rawText above; the task stays in needs-clarification/
                    # exactly as-is, ready for the existing generic /resolve endpoint
                    # (already reused unchanged) to send it to queue/adhoc/ for a fresh
                    # agentic draft once a human decides it's ready.
                    pass
                else:
                    nc.pop("suggested", None)
                    nc["suggestionAttempted"] = False
                    # Brain Dump #77: reset alongside suggestionAttempted so a human-
                    # reopened task gets a fresh automatic low-then-high reasoning pair
                    # again, not just the low tier (see task-sources.js's
                    # nextPathPrefetchResolveTask()).
                    nc["highReasoningAttempted"] = False
                    # Bumped so nextPathPrefetchResolveTask()'s resolve-task id includes
                    # the attempt number -- without this, a second attempt's id collides
                    # with the first attempt's now-done/ file forever (taskIdExistsInQueue()
                    # checks done/ too), silently blocking every re-attempt after Discuss.
                    nc["attempt"] = nc.get("attempt", 1) + 1
                held_path.write_text(json.dumps(held_task, indent=2), encoding="utf-8")

    return jsonify({"session": session, "entry": entry, "noteUpdated": note_updated, "heldTask": held_task})
