from flask import Blueprint, abort, jsonify, request, session

from datetime import datetime, timedelta, timezone
from pathlib import Path
import json
import os
import re
import subprocess
import tempfile

# The app.py helpers these views call (ENV_FILE_PATH, PACKAGE_ROOT, QUEUE_STATES, SRC_DIR, _archive_task_file, _call_discuss, _discuss_provider_args, _files_touched_for, _incoming_task_links, _outgoing_task_links, _record_manual_requeue, _repeated_blocker_match, _task_cost_summary, _task_input_summary, _work_log_for, get_active_grep_dirs, get_active_repo_root, get_pipeline_dir, instances_dir, logger, queue_dir, read_env_file, read_json_safe) are
# imported lazily inside each view: app.py imports THIS module to register the
# blueprint, so a top-level `from app import ...` is a circular import that only
# fails when app.py is the entrypoint (how the dashboard runs). By the time a view
# runs, app.py is fully initialised and the import is just a dict lookup. (Same
# pattern as routes/concepts.py, routes/second_brain.py, routes/reports.py.)

task_bp = Blueprint("task-bp", __name__)

# Optional operator feedback on a manual requeue (api_task_requeue's "feedback" body key): one more entry of the array-of-strings priorRejectionFeedback.
# Valid reasonCode values for a manual archive (api_task_archive's optional body key). Omitted -> stamped 'MANUAL'.
VALID_ARCHIVE_REASONS = ['STALLED', 'MODEL_FAILURE', 'INFRA_ERROR', 'BUDGET_EXHAUSTED', 'MANUAL']
REQUEUE_FEEDBACK_MAX_CHARS = 2000
# Requester identity recorded on a priorCorrections mark (same literal the acceptance override uses).
REQUEUE_CORRECTION_BY = "operator terminal"
_REQUEUE_FEEDBACK_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")


def _caller_name(body):
    # Who asked for this change: the body's optional "caller" key (a person, session, overseer, hub worker or carry).
    # A missing, empty or non-string value is stored as "unknown"; the request is never refused over it (P-4).
    raw = body.get("caller") if isinstance(body, dict) else None
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    return "unknown"


def _clean_requeue_feedback(raw):
    # Strip C0 control characters and DEL, trim, cap the length. None when nothing usable remains.
    cleaned = _REQUEUE_FEEDBACK_CONTROL_RE.sub("", raw).strip()
    return cleaned[:REQUEUE_FEEDBACK_MAX_CHARS] or None


def _is_apply_only_failure(task):
    """Check if task failed only at apply and has a rawDiff to preserve.
    
    A carried task whose apply failed keeps its rawDiff across requeue only when:
    - The failure was at apply stage (blockedStage == 'apply')
    - The record carried a reviewed diff (localVerdict 'approved' with 2+ votes, or the review's
      'Confident majority APPROVE ...' text with 2+ votes whose verdict is APPROVE)
    - The task has a rawDiff field
    
    Otherwise the rawDiff was cleared and the task went to pending/drafting, losing
    the approved result and forcing a full redraft from title.
    """
    if not task.get('rawDiff'):
        return False
    if task.get('blockedStage') != 'apply':
        return False
    local_votes = task.get('localVotes', [])
    if not isinstance(local_votes, list):
        return False
    verdict = task.get('localVerdict')
    # Legacy exact shape: localVerdict 'approved' with two or more votes.
    if verdict == 'approved':
        return len(local_votes) >= 2
    # The shape the review really writes: 'Confident majority APPROVE (votes: N/M real) ...'
    # with at least two votes whose verdict is APPROVE. Any other verdict text is not approved.
    if not isinstance(verdict, str) or not verdict.startswith('Confident majority APPROVE'):
        return False
    approve_votes = [v for v in local_votes if isinstance(v, dict) and v.get('verdict') == 'APPROVE']
    return len(approve_votes) >= 2


def _registered_project_entry(value, registry):
    """The registry entry a project value names, or None: matches the label, the repoRoot as written, or the SAME directory spelled another way (a symlinked path,
    a trailing slash): the registry holds one spelling and callers use others (2026-12-02: the answer route answered 400 'unknown project' for a path that named
    a registered project through a symlink, and 404 for its label). Pure: reads only the registry list it is given and resolves paths."""
    text = str(value or "").strip()
    if not text:
        return None
    entries = [p for p in registry if isinstance(p, dict)]
    for p in entries:
        if p.get("label") == text:
            return p
    real = os.path.realpath(text)
    for p in entries:
        root = p.get("repoRoot")
        if root and (root == text or os.path.realpath(root) == real):
            return p
    return None


def _project_root_for(project):
    """A queue row's project as the list route gives it (dashboard-across-all-repos FF-1/1c, HUB0677-01): /api/queue/<state> items carry the project LABEL
    (routes/queue_page_index.py: the sentinel "active" for the active project, else the registry label), while resolve_scope needs a repoRoot. "active"
    -> None (the active project's queue); a registered label -> that entry's repoRoot; anything else (a path, an unknown label) is returned unchanged, so
    an unknown label still answers 404 and never falls back to the active project."""
    if not project or not isinstance(project, str):
        return project
    if project == "active":
        return None
    if "/" in project:
        return project
    from app import read_project_registry
    for e in read_project_registry():
        if isinstance(e, dict) and e.get("label") == project and e.get("repoRoot"):
            return e["repoRoot"]
    return project


def _qdir_for_request(body=None, queue_only=False, project=None):
    """(queue dir, scope) for the project a request names (2026-10-30). `?project=<repoRoot>` (or "project" in a JSON body) selects another registered
    project's queue exactly like the branch and premium routes do (branch_projects.resolve_scope); absent or equal to the active project = the active
    project's queue as before, scope None. An unregistered project is a 404 and never falls back to the active one. `queue_only=True` (the archive route) also accepts a registered project that is not its own git repo, via
    queue_projects.resolve_queue_dir; every other caller keeps the git-repo requirement."""
    from app import get_active_repo_root, queue_dir
    project = _project_root_for(project or request.args.get("project") or (body.get("project") if isinstance(body, dict) else None))
    if not project:
        return queue_dir(), None
    import branch_projects
    import queue_projects
    try:
        scope = branch_projects.resolve_scope(project, get_active_repo_root())
    except LookupError as e:
        if not queue_only:
            abort(404, description=str(e))
        try:
            qdir = queue_projects.resolve_queue_dir(project, get_active_repo_root())
        except LookupError as e2:
            abort(404, description=str(e2))
        return (qdir, None) if qdir else (queue_dir(), None)
    return (scope["qdir"], scope) if scope else (queue_dir(), None)


def _hub_project_for_request(body=None):
    """(pipeline_dir, repo_root, error_response) for hub routes (2026-11-10, HUB1112).

    Mirrors _qdir_for_request's project lookup but answers 409 with a reason for an
    unregistered project instead of aborting 404. Returns (None, None, (jsonify, 409))
    when the project is not registered, so the caller can return the error response
    directly. Returns (pipeline_dir, repo_root, None) when the project is registered
    (or absent, in which case pipeline_dir is the active project's pipeline dir and
    repo_root is the active repo root).
    """
    from app import get_active_repo_root, queue_dir
    project = request.args.get("project") or (body.get("project") if isinstance(body, dict) else None)
    if not project:
        return queue_dir().parent, get_active_repo_root(), None
    import branch_projects
    try:
        scope = branch_projects.resolve_scope(project, get_active_repo_root())
    except LookupError as e:
        return None, None, (jsonify({"ok": False, "reason": str(e)}), 409)
    if scope is None:
        return queue_dir().parent, get_active_repo_root(), None
    return scope["qdir"].parent, scope["repoRoot"], None


# 2026-09-17, root-caused live: /resolve and /answer below both move a held task from
# queue/needs-clarification/ into queue/adhoc/ for "a fresh draft pass", but neither ever
# clears the STALE blockedReason/blockedStage/status/localRejectCount fields the task
# already carried from BEFORE it was escalated (escalation only ever ADDS a
# needsClarification field + a needs-clarification history event -- it never clears the
# blocked-stage fields underneath). Landing back in adhoc/ still reading
# status:'blocked', blockedStage:'review', localRejectCount:2 (already AT the retry cap)
# makes the task indistinguishable from an already-exhausted blocked task: reject-retry-
# check.js's own in-place adhoc/ scan only picks up status:'blocked' entries at all, and
# once picked up, alreadyEscalatedSinceLastReadmission() (src/reject-retry-check.js)
# correctly sees the OLD needs-clarification history event with nothing after it proving
# a fresh cycle began, and refuses to touch it again -- so answering/resolving a task
# this way silently produces a permanently inert file instead of the "fresh draft pass"
# both routes' own docstrings/history text promise. Confirmed live: 3 real tasks
# answered via /answer during a 2026-09-17 sweep sat completely untouched afterward,
# each still showing its ORIGINAL pre-escalation blockedReason and a retry count already
# at cap.
#
# Mirrors src/reject-retry-check.js's READMIT_CLEAN_SLATE_FIELDS -- kept in sync by
# convention (no shared source of truth across the JS/Python boundary; see that
# constant's own comment). `status` is handled separately since the JS list never
# includes it (JS-side requeues always explicitly flip status themselves).
_NC_READMIT_CLEAN_SLATE_FIELDS = (
    "needsClarification", "localRejectCount", "ncTriageAttempts", "ncTriageBucketAttempts",
    "ncTriageDecision", "ncTriageReviewedAt", "retryableDraftBlock", "turnBudgetExhausted",
    "turnBudgetExhaustedBefore", "infraErrorRetry", "infraErrorNote", "adhocResolution",
    "subTaskProposals", "priorRejectionFeedback", "rawDiff", "implementResponse",
    "blockedReason", "blockedStage", "claimedAt", "isAgenticContinuation",
    "agenticContinuationCount", "agenticContinuationNote", "priorPartialDiff",
    "adhocDiffSubstanceFeedback", "adhocNoChangesClaimFeedback", "premiseReadmitCount",
    "_prevBlockSignature",
)


def _clean_slate_for_fresh_adhoc_attempt(data):
    """Mutates `data` in place: strips every stale blocked/rejected-attempt field so a
    task moved into queue/adhoc/ for a fresh draft pass is actually eligible for one,
    instead of reading as an already-exhausted blocked task. Called by both /resolve and
    /answer below, right before writing into adhoc_dir."""
    for field in _NC_READMIT_CLEAN_SLATE_FIELDS:
        data.pop(field, None)
    if data.get("status") == "blocked":
        data["status"] = "pending"


def _requeue_adhoc_cause_fixed(task_id, src, data, cause, qdir, scope, requeue_feedback=None):
    """A needs-clarification task of the adhoc shape whose stall had a CAUSE that is now fixed (a merged fix, a known-fixed defect) goes back to adhoc/ for a
    fresh draft. Until 2026-11-30 the requeue route refused every such task with a 400 and pointed at /answer, so the stalled-task worker's
    REQUEUE-KNOWN-FIXED and REQUEUE-AFTER-FIX decisions failed for every adhoc task in needs-clarification (27 failed rows, 20 tasks, in two days) and the
    tasks stayed parked although their fix had merged. /answer is the wrong door for them: it records a HUMAN DESIGN DECISION, and nobody decided anything.
    Same move as /answer: clean slate, premium fields carried, the file leaves needs-clarification only after it is written into adhoc/.

    When `requeue_feedback` is provided, the caller-supplied feedback is appended to
    `priorRejectionFeedback` (a legacy string-typed value is wrapped into a list), and the
    history event carries `requeueFeedback` so the record of why the task was requeued
    survives the clean-slate strip that would otherwise drop it."""
    from app import _record_manual_requeue
    now = datetime.now(timezone.utc).isoformat()
    data.setdefault("promptContext", {})
    raw_now = data["promptContext"].get("rawText")
    note = (
        f"NOTE (automatic requeue, {now}): the earlier attempt stalled on a cause that has since been fixed: {cause}\n"
        "No decision is needed from anyone. Implement the task as specified above."
    )
    if isinstance(raw_now, str) and raw_now.strip():
        data["promptContext"]["rawText"] = raw_now + "\n\n" + note
    else:
        # An empty request: the note must not become the whole request. It goes to priorRejectionFeedback (and the history event) instead.
        requeue_feedback = note if requeue_feedback is None else f"{requeue_feedback}\n\n{note}"
    # Snapshot the existing priorRejectionFeedback BEFORE clean-slate strips it, so the
    # feedback append can see and preserve any prior entries (including a legacy string).
    prior_snapshot = data.get("priorRejectionFeedback")
    _clean_slate_for_fresh_adhoc_attempt(data)
    history_event = {
        "stage": "needs-clarification-cause-fixed", "at": now,
        "detail": f"Requeued to adhoc/ for a fresh draft: the cause of the stall is fixed ({cause[:300]}).",
    }
    if requeue_feedback is not None:
        if prior_snapshot is None:
            prior = [requeue_feedback]
        elif isinstance(prior_snapshot, str):
            # Legacy shape: a single feedback string, not a list yet.
            prior = [prior_snapshot, requeue_feedback]
        else:
            # Already a list: preserve existing entries and append.
            prior = list(prior_snapshot)
            prior.append(requeue_feedback)
        data["priorRejectionFeedback"] = prior
        history_event["requeueFeedback"] = requeue_feedback
    elif prior_snapshot is not None:
        # No new feedback, but the clean-slate stripped the existing value -- restore it
        # so a cause-fixed requeue without feedback leaves priorRejectionFeedback unchanged.
        data["priorRejectionFeedback"] = prior_snapshot
    data.setdefault("history", []).append(history_event)
    adhoc_dir = qdir / "adhoc"
    adhoc_dir.mkdir(parents=True, exist_ok=True)
    dest = adhoc_dir / f"{task_id}.json"
    if dest.exists():
        abort(409, description=f"'{task_id}' already has a task in adhoc/")
    _carry_premium_fields(src, data)
    dest.write_text(json.dumps(data, indent=2), encoding="utf-8")
    src.unlink()
    _record_manual_requeue(data, reason_hint=f"needs-clarification requeued, cause fixed: {cause[:200]}", requeue_writer="cause-fixed", pipeline_dir=scope["pipelineDir"] if scope else None)
    return jsonify({"id": task_id, "requeued": True, "to": "adhoc"})


_PARTIAL_WORK_FIELDS = ("priorPartialDiff", "agenticContinuationNote", "agenticContinuationCount", "isAgenticContinuation")


def _partial_work_decision(data, limit, drop):
    """Pure: what a manual requeue does with a continuation's partial work. 'none' for a non-continuation; otherwise
    'dismiss_no_limit' (no limit supplied), 'dismiss_limit' (count at or above the limit), 'drop' (dropPartial true) or 'keep'."""
    if data.get("isAgenticContinuation") is not True:
        return "none"
    if limit is None:
        return "dismiss_no_limit"
    count = data.get("agenticContinuationCount")
    if not isinstance(count, int) or isinstance(count, bool):
        count = 0
    if count >= limit:
        return "dismiss_limit"
    return "drop" if drop else "keep"


def _partial_work_events(task_id, qdir, data, decision, now_iso):
    """History events for a partial-work decision. A drop writes the dropped fields to the archive FIRST; a write error propagates,
    so the caller writes no new record."""
    if decision == "none":
        return []
    if decision == "keep":
        n = len(str(data.get("priorPartialDiff") or ""))
        return [{"stage": "partial-work", "at": now_iso, "detail": f"partial work kept ({n} characters)"}]
    if decision == "drop":
        archive_dir = qdir / "done" / "_archived_no_action"
        archive_dir.mkdir(parents=True, exist_ok=True)
        kept = {f: data[f] for f in _PARTIAL_WORK_FIELDS if f in data}
        kept["id"] = task_id
        kept["droppedAt"] = now_iso
        (archive_dir / f"{task_id}.dropped-partial.json").write_text(json.dumps(kept, indent=2), encoding="utf-8")
        return [{"stage": "partial-work", "at": now_iso, "detail": "partial work dropped on request"}]
    reason = "continuation limit reached" if decision == "dismiss_limit" else "no limit supplied"
    return [{"stage": "partial-work", "at": now_iso, "detail": f"partial work not kept: {reason}"}]


_PREMIUM_FIELDS = ("premiumPriority", "premiumSetBy", "premiumSetAt")


def _carry_premium_fields(src_path, data):
    """Re-reads the source file (no lock helper exists in this module, so this is a fresh read
    immediately before the write) and copies the premium fields into `data` in place, after any
    clean-slate stripping, so a needs-clarification -> adhoc move never loses them."""
    from app import read_json_safe
    current_src = read_json_safe(src_path) or {}
    for field in _PREMIUM_FIELDS:
        if field in current_src:
            data[field] = current_src[field]


@task_bp.route("/api/task/<state>/<task_id>")
def api_task_detail(state, task_id):
    from app import QUEUE_STATES, _files_touched_for, _incoming_task_links, _outgoing_task_links, _task_cost_summary, _task_input_summary, _work_log_for, queue_dir, read_json_safe
    from repeat_hold import STATES as HOLD_STATES, repeat_hold_for
    from task_replaced_by import replaced_by_for
    qdir, _scope = _qdir_for_request()   # ?project=<repoRoot> reads that registered project's queue; absent = the active project (same as before)
    if not qdir:
        abort(404)

    if state == "drafting":
        drafting_root = qdir / "drafting"
        if drafting_root.is_dir():
            for candidate in drafting_root.rglob(f"{task_id}.json"):
                data = read_json_safe(candidate)
                if data:
                    return jsonify({**data, "_costSummary": _task_cost_summary(task_id), "_filesTouched": _files_touched_for(data), "_requestInput": _task_input_summary(data), "_workLog": _work_log_for(task_id), "_incomingLinks": _incoming_task_links(task_id), "_outgoingLinks": _outgoing_task_links(task_id), "_replacedBy": replaced_by_for(qdir, task_id)})
        abort(404)

    if state not in QUEUE_STATES:
        abort(404)
    f = qdir / state / f"{task_id}.json"
    data = read_json_safe(f)
    if not data:
        abort(404)
    return jsonify({**data, "_repeatHold": repeat_hold_for(task_id, data) if state in HOLD_STATES else None, "_costSummary": _task_cost_summary(task_id), "_filesTouched": _files_touched_for(data), "_requestInput": _task_input_summary(data), "_workLog": _work_log_for(task_id), "_incomingLinks": _incoming_task_links(task_id), "_outgoingLinks": _outgoing_task_links(task_id), "_replacedBy": replaced_by_for(qdir, task_id)})


_HOLD_STATES = ('pending', 'adhoc')


def _read_task_json(path):
    try:
        return json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None


def _write_task_json_atomic(path, data):
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix='.hold-', suffix='.tmp')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as fh:
            json.dump(data, fh, indent=2)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _hold_cas_update(qdir, state, task_id, expected_hold, new_hold, event):
    # Compare-and-set: rewrite the task only if its hold still equals the value the caller read.
    path = qdir / state / f'{task_id}.json'
    current = _read_task_json(path)
    if current is None:
        abort(404)
    if current.get('hold') != expected_hold:
        abort(409, description=f'{task_id} hold changed while this request ran; retry')
    current['hold'] = new_hold
    current.setdefault('history', []).append(event)
    _write_task_json_atomic(path, current)
    return current


@task_bp.route("/api/task/<state>/<task_id>/hold", methods=["POST"])
def api_task_hold(state, task_id):
    # Places a hold on a pending or adhoc task. Body: {"reason": str, "owner": str}, both required.
    # Writes hold = {id, active, reason, owner, setAt, skipCount: 0} and appends one history event of type 'hold'.
    body = request.get_json(silent=True) or {}
    if state not in _HOLD_STATES:
        abort(409, description=f'holds apply only to pending or adhoc tasks, not {state}')
    reason = str(body.get('reason') or '').strip()
    owner = str(body.get('owner') or '').strip()
    if not reason or not owner:
        abort(400, description='reason and owner are required')
    qdir, _scope = _qdir_for_request(body)
    if not qdir:
        abort(404)
    current = _read_task_json(qdir / state / f'{task_id}.json')
    if current is None:
        abort(404)
    prior = current.get('hold')
    if isinstance(prior, dict) and prior.get('active'):
        abort(409, description=f'{task_id} already has an active hold')
    now = datetime.now(timezone.utc).isoformat()
    new_hold = {'id': task_id, 'active': True, 'reason': reason, 'owner': owner, 'setAt': now, 'skipCount': 0}
    event = {'type': 'hold', 'stage': 'hold', 'at': now, 'detail': f'held by {owner}: {reason}'}
    _hold_cas_update(qdir, state, task_id, prior, new_hold, event)
    return jsonify({'id': task_id, 'hold': new_hold})


@task_bp.route("/api/task/<state>/<task_id>/release", methods=["POST"])
def api_task_release(state, task_id):
    # Sets hold.active to false and appends one history event of type 'release'. 409 when no active hold exists.
    body = request.get_json(silent=True) or {}
    if state not in _HOLD_STATES:
        abort(409, description=f'holds apply only to pending or adhoc tasks, not {state}')
    qdir, _scope = _qdir_for_request(body)
    if not qdir:
        abort(404)
    current = _read_task_json(qdir / state / f'{task_id}.json')
    if current is None:
        abort(404)
    prior = current.get('hold')
    if not (isinstance(prior, dict) and prior.get('active')):
        abort(409, description=f'{task_id} has no active hold to release')
    now = datetime.now(timezone.utc).isoformat()
    new_hold = {**prior, 'active': False}
    event = {'type': 'release', 'stage': 'release', 'at': now, 'detail': 'hold released'}
    _hold_cas_update(qdir, state, task_id, prior, new_hold, event)
    return jsonify({'id': task_id, 'hold': new_hold})


def _find_drafting_lane_file(drafting, task_id):
    # The record file for task_id inside queue/drafting/<lane>/, or None. A lane counts only when <task_id>.json is a FILE in it;
    # an empty lane (or a lane that merely exists) is skipped, so the write can never land in a lane that does not hold the record.
    if not drafting.is_dir():
        return None
    for lane in sorted(drafting.iterdir()):
        candidate = lane / f"{task_id}.json"
        if lane.is_dir() and candidate.is_file():
            return candidate
    return None


@task_bp.route("/api/task/drafting/<task_id>/stop", methods=["POST"])
def api_task_drafting_stop(task_id):
    """Asks the drafting worker to stop after the current pass: sets stopAfterPass true on the task record and appends one history event
    of type 'stop'. Repeated stops keep the flag true and append another event. 404 for an unknown id or when no lane holds the record;
    500 when the record cannot be read (nothing written); 409 when the record leaves its lane between the lookup and the write.
    Known limit: the re-check and the atomic replace are not one locked step, so a lane move in that narrow gap can still race;
    the response is the record as written, not a proof that the stop reached the worker."""
    body = request.get_json(silent=True) or {}
    qdir, _scope = _qdir_for_request(body)
    if not qdir:
        abort(404)
    path = _find_drafting_lane_file(qdir / "drafting", task_id)
    if path is None:
        abort(404, description=f"'{task_id}' not found in any drafting lane")
    current = _read_task_json(path)
    if current is None:
        abort(500, description=f"'{task_id}' record could not be read; nothing changed")
    now = datetime.now(timezone.utc).isoformat()
    current["stopAfterPass"] = True
    current.setdefault("history", []).append({
        "type": "stop", "stage": "stop", "at": now,
        "detail": "stop requested: halt after the current drafting pass",
    })
    # Re-check just before the write: if the lane moved the file meanwhile, do not recreate it in the old lane.
    if not path.is_file():
        abort(409, description=f"'{task_id}' left its drafting lane while this request ran; retry")
    _write_task_json_atomic(path, current)
    return jsonify(current)


def _mark_archived(src):
    """An archive that keeps dependents waiting leaves no stamp, so it says 'archived' in the history: src/dependency-release.js reads that
    line, and an archived shared-branch step that never applied releases nothing. False when the record cannot be marked."""
    try:
        data = json.loads(src.read_text(encoding="utf-8"))
        data.setdefault("history", []).append({
            "stage": "archived", "at": datetime.now(timezone.utc).isoformat(),
            "detail": "archived by a human via the dashboard; the tasks that wait on it were not released"})
        tmp = src.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
        tmp.replace(src)
        return True
    except (OSError, ValueError, AttributeError):
        return False


@task_bp.route("/tasks/<task_id>/retire-superseded", methods=["POST"])
def api_task_retire_superseded(task_id):
    """Retire a stuck task as superseded by a merged task or branch (HUB0501 2/4).

    POST /tasks/<id>/retire-superseded?project=<repoRoot> with JSON body {"replacement": "<id or branch>"}. The queue folder is resolved
    like the archive route (_qdir_for_request, queue_only). Only the exact record in queue/needs-clarification/ or queue/blocked/ moves;
    the replacement rules live in retire_superseded.py. 200 {"ok": true, "task_id", "replacement"}. A missing or non-object body, or a
    missing replacement, is 400 and writes nothing. A refused retire is 400 {"ok": false, "error"}, the record stays where it was, and the
    refusal is appended to queue/retire-refused.jsonl.
    """
    from retire_superseded import retire_as_superseded
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return jsonify({"ok": False, "error": "body must be a JSON object"}), 400
    replacement = body.get("replacement")
    if not isinstance(replacement, str) or not replacement.strip():
        return jsonify({"ok": False, "error": "replacement must be a non-empty task id or branch"}), 400
    qdir, _scope = _qdir_for_request(body, queue_only=True)
    if not qdir:
        abort(404)
    result = retire_as_superseded(qdir, task_id, replacement.strip(), "dashboard")
    if not result.get("ok"):
        return jsonify(result), 400
    return jsonify(result)


@task_bp.route("/api/task/<state>/<task_id>/archive", methods=["POST"])
def api_task_archive(state, task_id):
    """Manual archive (Job Status > Blocked/Done tabs, per-row button): moves the task file
    to queue/done/_archived_no_action/ via _archive_task_file (see its own header). A blocked / needs-clarification /
    awaiting-confirm archive first stamps terminalDisposition 'abandoned' (+ manualArchive, optional JSON body `reason`) via
    _stamp_manual_archive so the record is never left 'unclassified'.
    Load-bearing detail (CORRECTED 2026-09-24 -- this used to say the opposite): src/task-sources.js's taskIdExistsInQueue() DOES
    check queue/done/_archived_no_action/<id>.json (and the dated _archived/<YYYY-MM>/ buckets), so an archived task's id stays
    reserved and its generator will NOT recreate it. Retiring a task therefore does not "free" its underlying item for reconsideration;
    it is closed for good unless the archived file is moved back. 'needs-clarification' included since
    2026-08-16 -- "reject the dump" (Discuss session on context-aware-file-path-prefetch-
    job.md) is exactly this action for a held task the user decides isn't worth chasing
    down an anchor for. 'awaiting-confirm' included the same day, same reasoning -- DENYING
    a delete-containing batch (the awaiting-confirm gate's own opposite of /confirm below)
    is exactly this action too: give up on it rather than let it apply.
    
    Queue-owner resolution (HUB1128): resolve the task's actual folder via _find_task_record_anywhere
    rather than trusting the request path, so a task moved between folders between request formation
    and execution is archived from its real location. Refuse with 409 if the task is already in
    queue/done/ or queue/_archived_/*. For queue/review/ and queue/drafting/, refuse with 409 only
    if an instance in instances/*.json has a live (non-stale) currentTaskId claim on this task --
    a stale claim (older than WORKING_STALE_SECONDS / OTHER_STALE_SECONDS) is treated as dead and
    does not block the archive."""
    from app import (
        _archive_task_file, _find_task_record_anywhere, _stamp_manual_archive, TaskLookupConflict,
        OTHER_STALE_SECONDS, WORKING_STALE_SECONDS, instances_dir, parse_hb_timestamp,
        read_json_safe,
    )
    body = request.get_json(silent=True) or {}
    qdir, _scope = _qdir_for_request(body, queue_only=True)
    if not qdir:
        project_value = request.args.get("project") or (body.get("project") if isinstance(body, dict) else None)
        return jsonify({"error": "no queue dir for project", "project": project_value, "holdingLane": None}), 404
    
    # Resolve the task's ACTUAL folder, not the one the request path claims.
    try:
        data, resolved_state = _find_task_record_anywhere(qdir, task_id)
    except TaskLookupConflict as exc:
        return jsonify({"error": str(exc), "holdingLane": None}), 409
    if not data:
        # A record that cannot be read is still on disk: it is archived unchanged, under the same rules as a readable one.
        from app import QUEUE_STATES
        on_disk = [s for s in QUEUE_STATES if (qdir / s / f"{task_id}.json").is_file()]
        if any((qdir / "drafting").glob(f"*/{task_id}.json")):
            on_disk.append("drafting")
        if len(on_disk) > 1:
            return jsonify({"error": f"task '{task_id}' exists in more than one active location: {', '.join(on_disk)}", "holdingLane": None}), 409
        if on_disk:
            data, resolved_state = {"id": task_id}, on_disk[0]
    if not data:
        if task_id.startswith("question-") and (qdir / "questions" / f"{task_id}.json").is_file():
            from routes.concerns import close_held_question   # queue/questions/ holds what waits on the owner: it is closed, not archived
            return close_held_question(task_id, body.get("reason"), qdir.parent)
        from app import QUEUE_STATES
        return jsonify({"error": f"task '{task_id}' not found", "taskId": task_id, "searchedFolders": ["drafting"] + list(QUEUE_STATES) + ["questions"], "holdingLane": None}), 404
    
    # Refuse terminal folders: done/ and _archived_/* are not movable.
    if resolved_state in ("done", "archived", "superseded"):
        if resolved_state == "archived":
            archived_file = qdir / "done" / "_archived_no_action" / f"{task_id}.json"
            if archived_file.is_file():
                folder = "queue/done/_archived_no_action"
            else:
                folder = "queue/done/_archived/<YYYY-MM>/"
        elif resolved_state == "superseded":
            folder = "queue/done/_superseded"
        else:
            folder = "queue/done"
        return jsonify({"error": f"'{task_id}' is already in {folder}", "folder": folder, "holdingLane": None}), 409
    
    # Resolve the source path based on the actual folder.
    src = None
    if resolved_state == "review":
        src = qdir / "review" / f"{task_id}.json"
    elif resolved_state == "drafting":
        drafting = qdir / "drafting"
        if drafting.is_dir():
            for lane in drafting.iterdir():
                candidate = lane / f"{task_id}.json"
                if lane.is_dir() and candidate.is_file():
                    src = candidate
                    break
    elif resolved_state in ("blocked", "needs-clarification", "awaiting-confirm", "adhoc", "pending", "coordinating"):
        src = qdir / resolved_state / f"{task_id}.json"
    
    if not src:   # approved/: the apply pass works from these records, so one is never archived from under it
        return jsonify({"error": f"'{task_id}' is in queue/{resolved_state}, which is not archived from", "folder": f"queue/{resolved_state}", "holdingLane": None}), 409
    
    # For review/ and drafting/: check for live instance claims.
    if resolved_state in ("review", "drafting", "coordinating"):
        inst_dir = instances_dir()
        if inst_dir and inst_dir.is_dir():
            now = datetime.now(timezone.utc)
            for f in inst_dir.glob("*.json"):
                inst = read_json_safe(f)
                if not inst or not isinstance(inst, dict):
                    continue
                if inst.get("currentTaskId") != task_id:
                    continue
                last_hb = parse_hb_timestamp(inst.get("lastHeartbeat"))
                if not last_hb:
                    continue
                age = (now - last_hb).total_seconds()
                threshold = WORKING_STALE_SECONDS if inst.get("status") == "working" else OTHER_STALE_SECONDS
                if age <= threshold:
                    # Live claim: refuse.
                    holding_lane = inst.get("instanceId")
                    folder = f"queue/{resolved_state}"
                    from app import logger
                    logger.info("archive-refused taskId=%s state=%s reason=live-claim holdingLane=%s", task_id, resolved_state, holding_lane)
                    return jsonify({"error": f"'{task_id}' is currently held by '{holding_lane}' in {folder}", "folder": folder, "holdingLane": holding_lane}), 409
    
    if not src.is_file():
        return jsonify({"error": f"'{task_id}' is recorded in queue/{resolved_state} but its file is missing there", "folder": f"queue/{resolved_state}", "holdingLane": None}), 404
    
    dest = qdir / "done" / "_archived_no_action" / src.name
    if dest.exists():
        return jsonify({"error": f"an archived copy of '{src.stem}' already exists", "folder": "queue/done/_archived_no_action", "holdingLane": None}), 409
    # Record what this archive MEANS before moving it (see _stamp_manual_archive): without a disposition the task is
    # "unclassified" forever and silently blocks anything that dependsOn it.
    # reasonCode is optional (absent or null -> 'MANUAL'); when supplied it must be a known code. Checked before any mutation.
    reason_code = body.get("reasonCode")
    if reason_code is not None and reason_code not in VALID_ARCHIVE_REASONS:
        return jsonify({"error": "reasonCode must be one of: " + ", ".join(VALID_ARCHIVE_REASONS), "validReasonCodes": VALID_ARCHIVE_REASONS}), 400
    # Tasks that wait on this one: archiving stamps 'abandoned', which RELEASES them (src/dependency-release.js). A caller that does not say so (body `dependents`: 'release')
    # does not release them: the record is archived without the stamp and the answer names them. A reason that re-files the work moves them to the re-file instead (below), as before.
    from dependency_move import open_dependents, refiled_ids
    choice = body.get("dependents")
    if choice is not None and choice not in ("release", "keep"):
        return jsonify({"error": "dependents must be 'release' or 'keep'"}), 400
    from app_task_helpers import _GIVE_UP_ARCHIVE_STATES   # only these archives stamp a disposition, so only they release anyone
    waiting = [] if (resolved_state not in _GIVE_UP_ARCHIVE_STATES or refiled_ids(body.get("reason"), [task_id])) else open_dependents(qdir, task_id)
    keep_waiting = bool(waiting) and choice != "release"
    stamped = False if keep_waiting else _stamp_manual_archive(src, resolved_state, body.get("reason"), reason_code)
    if keep_waiting and not _mark_archived(src):
        return jsonify({"error": f"'{task_id}' was not archived: its record could not be marked, and an unmarked shared-branch step releases the tasks that wait on it", "holdingLane": None}), 500
    try:
        _archive_task_file(qdir, src)
    except FileExistsError as e:
        return jsonify({"error": str(e), "folder": "queue/done/_archived_no_action", "holdingLane": None}), 409
    # A reason that says the work was re-filed ('replaced by <id>', 'goal re-filed as <id>') moves this task's dependents onto the re-file, so they
    # keep waiting for real work instead of treating the 'abandoned' stamp as satisfied (dependency_move.py).
    from dependency_move import move_dependents
    moved = move_dependents(qdir, [task_id], body.get("reason"))
    out = {"id": task_id, "archived": True, "disposition": "abandoned" if stamped else None}
    if waiting:                                       # only an archive that has dependents adds these keys
        out["dependents"] = waiting
        out["dependentsReleased"] = not keep_waiting
    if moved["to"]:                                   # only a re-file adds the key: a plain archive answers exactly as before
        out["dependentsMoved"] = moved
        out["held"] = moved["held"]
    return jsonify(out)


# Where a hub's not-yet-finished child can be sitting and safely retired (nothing is working on it), vs. where it is IN FLIGHT (a worker,
# reviewer or apply loop may be holding it right now). queue/adhoc and queue/derived are here on purpose: QUEUE_STATES does not list them, so
# _find_task_record_anywhere cannot see a decomposed hub's ready children.
_HUB_RETIRABLE_STATES = ("adhoc", "derived", "pending", "blocked", "needs-clarification", "awaiting-confirm", "research")
_HUB_IN_FLIGHT_STATES = ("review", "approved")


def _hub_child_location(qdir, child_id):
    """(state, path) of a hub child: a retirable dir, an in-flight dir (incl. any drafting/<lane>/), 'terminal' when it already finished or was
    archived (nothing left to retire), 'hub' when it is itself a coordinating hub, else (None, None) (the record is gone)."""
    for state in _HUB_RETIRABLE_STATES + _HUB_IN_FLIGHT_STATES:
        f = qdir / state / f"{child_id}.json"
        if f.is_file():
            return state, f
    drafting = qdir / "drafting"
    if drafting.is_dir():
        for lane in drafting.iterdir():
            f = lane / f"{child_id}.json"
            if lane.is_dir() and f.is_file():
                return "drafting", f
    if (qdir / "coordinating" / f"{child_id}.json").is_file():
        return "hub", None
    done = qdir / "done"
    if (done / f"{child_id}.json").is_file() or (done / "_archived_no_action" / f"{child_id}.json").is_file() or (done / "_superseded" / f"{child_id}.json").is_file():
        return "terminal", None
    return None, None


@task_bp.route("/api/hub/<hub_id>/retire", methods=["POST"])
def api_hub_retire(hub_id):
    """Retire a whole coordinating hub as abandoned (2026-09-20): every unfinished child AND the hub record move to
    queue/done/_archived_no_action/ stamped terminalDisposition 'abandoned' (+ manualArchive + a history event), exactly like a single-task
    archive, so nothing that dependsOn them is left waiting on a state that can never clear and the ids stay 'already queued' (taskIdExistsInQueue
    checks that folder) so the same finding is not raised again.

    Why a hub-level route: /api/task/<state>/<id>/archive only accepts blocked / needs-clarification / awaiting-confirm / done, so it cannot touch
    a coordinating hub or a child still in queue/adhoc/. And archiving ONE child (say the stuck first step) would be wrong on its own: an
    'abandoned' record counts as a satisfied dependency, so its siblings would then unblock and run. The whole hub goes together.

    First driven by PF HUB0006, a phantom raised from a view of main that could not see an unmerged chain branch: its 3 children re-implemented
    a file (src/lib/tileGrid.ts) that already existed on the chain.

    All-or-nothing: refuses (409, nothing changed) if any child is in flight (review/approved/drafting: pulling a record from under a worker
    or reviewer corrupts it), is itself a coordinating hub (retire that one first), or already has an archived copy. Children that already
    finished (done/archived/superseded) or whose record is gone are left as they are. Body: {"reason": "<why>"} (optional).
    Returns {"hub", "archived": [child ids], "left": {child id: why}}."""
    from app import _archive_task_file, read_json_safe, logger
    body = request.get_json(silent=True) or {}
    qdir, _scope = _qdir_for_request(body)
    if not qdir:
        abort(404)
    hub_file = qdir / "coordinating" / f"{hub_id}.json"
    hub = read_json_safe(hub_file)
    if not isinstance(hub, dict):
        abort(404, description=f"no coordinating hub '{hub_id}'")
    reason = (body.get("reason") or "").strip() or None
    archive_dir = qdir / "done" / "_archived_no_action"

    to_retire, left, blockers = [], {}, []
    for sub in hub.get("subTasks") or []:
        child_id = sub.get("id") if isinstance(sub, dict) else None
        if not child_id:
            continue
        state, path = _hub_child_location(qdir, child_id)
        if state is None:
            left[child_id] = "record not found"
        elif state == "terminal":
            left[child_id] = "already finished or archived"
        elif state == "hub":
            blockers.append(f"{child_id} is itself a coordinating hub -- retire it first")
        elif state in _HUB_IN_FLIGHT_STATES or state == "drafting":
            blockers.append(f"{child_id} is in flight ({state}/)")
        elif (archive_dir / f"{child_id}.json").exists():
            blockers.append(f"an archived copy of {child_id} already exists")
        else:
            to_retire.append((child_id, state, path))
    if (archive_dir / f"{hub_id}.json").exists():
        blockers.append(f"an archived copy of the hub {hub_id} already exists")
    if blockers:
        abort(409, description="not retired, nothing changed: " + "; ".join(blockers))

    now_iso = datetime.now(timezone.utc).isoformat()

    def _stamp_and_archive(path, from_state, why_detail):
        data = read_json_safe(path)
        if isinstance(data, dict):
            data.setdefault("history", []).append({"stage": "abandoned", "at": now_iso, "detail": why_detail})
            if not data.get("terminalDisposition"):
                data["terminalDisposition"] = "abandoned"
            data["manualArchive"] = {"at": now_iso, "from": from_state, "reason": reason, "retiredWithHub": hub_id}
            try:
                path.write_text(json.dumps(data, indent=2), encoding="utf-8")
            except OSError as exc:  # best-effort stamp: the move below is what matters
                logger.error("Could not stamp the hub-retire disposition on %s: %s", path, exc)
        _archive_task_file(qdir, path)

    archived = []
    for child_id, state, path in to_retire:
        _stamp_and_archive(path, state, f"retired with hub {hub_id} by a human via the dashboard" + (f" -- {reason}" if reason else ""))
        archived.append(child_id)
    _stamp_and_archive(hub_file, "coordinating", "hub retired by a human via the dashboard" + (f" -- {reason}" if reason else "")
                       + (f"; retired {len(archived)} unfinished sub-task(s)" if archived else ""))
    # The hub worker retires a stuck hub with 'goal re-filed as <id>': dependents of the hub (and of the pieces retired with it) move onto the re-file
    # (dependency_move.py). A reason with no re-file keeps 'abandoned = satisfied'.
    from dependency_move import move_dependents
    moved = move_dependents(qdir, [hub_id] + archived, reason)
    out = {"hub": hub_id, "archived": archived, "left": left}
    if moved["to"]:                                   # only a re-file adds the key: a plain retire answers exactly as before
        out["dependentsMoved"] = moved
        out["held"] = moved["held"]
    return jsonify(out)


@task_bp.route("/api/hub/<hub_id>/waive-abandoned", methods=["POST"])
def api_hub_waive_abandoned(hub_id):
    """Set `abandonedPiecesWaived: true` on a coordinating hub (2026-11-05): the owner's explicit "merge it anyway" that _summarize_hub reads
    (app_branch_helpers.py). An ABANDONED piece counts as finished for hub auto-completion but is not code that shipped, so a hub with one is never
    readyToMerge; before this route nothing could set the flag. The hub worker uses it after it has either replaced the abandoned piece (the
    replacement is a piece of the same hub and must still be built) or found the piece's work already on the base.

    Body: {"reason": "<why>"} (required, recorded on the hub record and in its history); `?project=<repoRoot>` selects another registered project.
    404 no such coordinating hub; 400 no reason; 409 the hub has no abandoned piece (nothing to waive). Idempotent: waiving twice answers 200 with
    `alreadyWaived: true`. Returns {"hub", "waived": true, "abandoned": [piece ids], "alreadyWaived"?}."""
    from app import read_json_safe, logger
    body = request.get_json(silent=True) or {}
    qdir, _scope = _qdir_for_request(body)
    if not qdir:
        abort(404)
    hub_file = qdir / "coordinating" / f"{hub_id}.json"
    hub = read_json_safe(hub_file)
    if not isinstance(hub, dict):
        abort(404, description=f"no coordinating hub '{hub_id}'")
    reason = (body.get("reason") or "").strip()
    if not reason:
        abort(400, description="a reason is required")
    abandoned = [st.get("id") for st in hub.get("subTasks") or [] if isinstance(st, dict) and st.get("status") == "abandoned"]
    if not abandoned:
        abort(409, description="the hub has no abandoned piece; nothing to waive")
    if hub.get("abandonedPiecesWaived") is True:
        return jsonify({"hub": hub_id, "waived": True, "abandoned": abandoned, "alreadyWaived": True})
    now_iso = datetime.now(timezone.utc).isoformat()
    hub["abandonedPiecesWaived"] = True
    hub.setdefault("history", []).append({"stage": "abandoned-pieces-waived", "at": now_iso, "detail": f"abandoned piece(s) {', '.join(abandoned)} waived: {reason}"})
    try:
        hub_file.write_text(json.dumps(hub, indent=2), encoding="utf-8")
    except OSError as exc:
        logger.error("Could not write the waiver on %s: %s", hub_file, exc)
        abort(500, description=f"could not write the hub record: {exc}")
    return jsonify({"hub": hub_id, "waived": True, "abandoned": abandoned})


@task_bp.route("/api/hub/<hub_id>/pieces", methods=["POST"])
def api_hub_add_piece(hub_id):
    """Add a follow-up piece to a hub that is already coordinating (2026-10-31, HUB0295-05).

    A hub's piece list is fixed when it is decomposed, and `_summarize_hub` computes readyToMerge from it, so a corrective piece filed by hand
    never held the hub back: the hub read "ready to merge" without it. This appends the piece to the hub's `subTasks` (and writes its child
    record on the hub's stacked chain); the coordinator sweep then renumbers the not-yet-started pieces. Single implementation: src/hub-add-piece.js,
    run here as a subprocess exactly like /rereview, so the route and the CLI can never diverge.

    `hub_id` is the hub RECORD id (the file name in queue/coordinating/, like /retire), not the HUBnnnn label. Body, a NEW piece:
    {"title": "...", "rawText": "<self-contained piece text>", "files": ["path", ...]?, "dependsOn": ["id"]?, "reason": "why"?};
    or ADOPT a child that already exists: {"adopt": "<child id>", "reason": "why"?}. `?project=<repoRoot>` selects another registered project.
    Returns the CLI's JSON {ok, id, total, seq?, adopted?, ownerGate?}: 404 no such coordinating hub, 400 bad body, 409 refused (duplicate id, child in
    another hub, file-decompose hub, several chains, switched off)."""
    from app import ENV_FILE_PATH, PACKAGE_ROOT, read_env_file
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        abort(400, description="body must be a JSON object")
    pipeline_dir, repo_root, err = _hub_project_for_request(body)
    if err is not None:
        return err
    adopt = body.get("adopt")
    title = body.get("title")
    raw_text = body.get("rawText")
    if adopt is not None and not (isinstance(adopt, str) and adopt.strip()):
        abort(400, description="adopt must be a non-empty child task id")
    if not adopt and not (isinstance(title, str) and title.strip() and isinstance(raw_text, str) and raw_text.strip()):
        abort(400, description="give a title and a rawText for a new piece, or adopt: <child id>")
    script = PACKAGE_ROOT / "src" / "hub-add-piece.js"
    args = ["node", str(script), hub_id, "--pipeline-dir", str(pipeline_dir), "--who", "dashboard"]
    reason = body.get("reason")
    if isinstance(reason, str) and reason.strip():
        args += ["--reason", reason.strip()]
    tmp_path = None
    env = {**os.environ, **read_env_file(ENV_FILE_PATH)}
    if repo_root:
        env["HUB_REPO_ROOT"] = str(repo_root)
    try:
        if adopt:
            args += ["--adopt", adopt.strip()]
        else:
            payload = {"rawText": raw_text}
            if isinstance(body.get("files"), list):
                payload["files"] = body["files"]
            if isinstance(body.get("prerequisiteHubs"), list):
                payload["prerequisiteHubs"] = body["prerequisiteHubs"]
            with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8") as fh:
                json.dump(payload, fh)
                tmp_path = fh.name
            args += ["--title", title.strip(), "--prompt-context-file", tmp_path]
            if isinstance(body.get("dependsOn"), list) and body["dependsOn"]:
                args += ["--depends-on", ",".join(str(d) for d in body["dependsOn"])]
        cp = subprocess.run(args, capture_output=True, text=True, timeout=60, env=env)
        result = json.loads((cp.stdout or "{}").strip().splitlines()[-1])
    except Exception as e:  # noqa: BLE001 -- surface a clean error, never a stack trace
        abort(500, description=f"add-piece failed: {e}")
    finally:
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
    if not result.get("ok"):
        status = 404 if str(result.get("error", "")).startswith("no coordinating hub") else 409
        return jsonify(result), status
    return jsonify(result)


@task_bp.route("/api/task/<state>/<task_id>/rereview", methods=["POST"])
def api_task_rereview(state, task_id):
    """Re-review: send a review-stage-blocked task BACK TO REVIEW with its draft intact -- no redraft.
    Every other requeue drops planResponse/implementResponse, so retrying a blocked task always meant a
    full (expensive) redraft even when the draft was fine and the REVIEW side was wrong (e.g. a
    deterministic gate that contradicted the prompt). Single implementation: src/rereview-task.js, run
    here as a subprocess the same way the assignable-tasks route runs next-claimable-task.js, so the
    dashboard, the CLI and any future caller can never diverge."""
    from app import ENV_FILE_PATH, PACKAGE_ROOT, read_env_file
    if state not in ("blocked", "needs-clarification"):
        abort(400, description="only a blocked or needs-clarification task can be re-reviewed")
    body = request.get_json(silent=True) or {}
    reason = (body.get("reason") or "").strip() or "re-review requested from the dashboard"
    qdir, scope = _qdir_for_request(body)
    if not qdir:
        abort(404)
    project = (scope or {}).get("label") or request.args.get("project") or body.get("project")
    script = PACKAGE_ROOT / "src" / "rereview-task.js"
    cmd = ["node", str(script), task_id, "--state", state, "--reason", reason]
    if project:
        cmd += ["--pipeline-dir", str(qdir.parent), "--project", str(project)]
    try:
        cp = subprocess.run(
            cmd,
            capture_output=True, text=True, timeout=30,
            env={**os.environ, **read_env_file(ENV_FILE_PATH)},
        )
        result = json.loads((cp.stdout or "{}").strip().splitlines()[-1])
    except Exception as e:  # noqa: BLE001 -- surface a clean error, never a stack trace
        abort(500, description=f"re-review failed: {e}")
    if not result.get("ok"):
        return jsonify(result), 409
    return jsonify(result)


@task_bp.route("/api/task/<state>/<task_id>/staleness-keep", methods=["POST"])
def api_task_staleness_keep(state, task_id):
    """Dismiss a stalenessFlag (adhoc-staleness-flag.js): the human looked and decided the
    task is still valid. Clears the flag and writes a `stalenessKeep` cooldown so the sweep
    does not re-flag it for AGENT_MANAGER_STALENESS_COOLDOWN_DAYS (default 21). The task
    stays exactly where it is -- this only affects the flag."""
    body = request.get_json(silent=True) or {}
    if state not in ("blocked", "needs-clarification"):
        abort(400, description="staleness flags only exist on blocked / needs-clarification tasks")
    qdir, scope = _qdir_for_request(body)
    project = (scope or {}).get("label") or request.args.get("project") or body.get("project")
    if not qdir:
        abort(404)
    src = qdir / state / f"{task_id}.json"
    if not src.is_file():
        abort(404)
    try:
        data = json.loads(src.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        abort(500, description="could not read the task file")
    data.pop("stalenessFlag", None)
    cooldown_days = int(os.environ.get("AGENT_MANAGER_STALENESS_COOLDOWN_DAYS") or 21)
    until = datetime.now(timezone.utc) + timedelta(days=cooldown_days)
    data["stalenessKeep"] = {"until": until.isoformat(), "by": "human", "at": datetime.now(timezone.utc).isoformat()}
    data.setdefault("history", []).append({
        "stage": "advisory", "at": datetime.now(timezone.utc).isoformat(),
        "detail": f"staleness flag dismissed by a human -- keep until {until.date().isoformat()}" + (f" (project {project})" if project else ""),
    })
    src.write_text(json.dumps(data, indent=2), encoding="utf-8")
    return jsonify({"id": task_id, "kept": True, "until": until.isoformat()})


@task_bp.route("/api/task/<state>/<task_id>/context-trim-keep", methods=["POST"])
def api_task_context_trim_keep(state, task_id):
    """Dismiss a contextTrimFlag (context-trim-sweep.js): the human looked and decided the
    task's grounding is fine as-is, or that re-anchoring genuinely can't help. Clears the
    flag and writes a `contextTrimKeep` cooldown so the sweep does not re-flag it for
    AGENT_MANAGER_CONTEXT_TRIM_SWEEP_KEEP_COOLDOWN_DAYS (default 21). The task stays exactly
    where it is -- this only affects the flag, same as staleness-keep above."""
    body = request.get_json(silent=True) or {}
    if state != "blocked":
        abort(400, description="context-trim flags only exist on blocked tasks")
    qdir, scope = _qdir_for_request(body)
    project = (scope or {}).get("label") or request.args.get("project") or body.get("project")
    if not qdir:
        abort(404)
    src = qdir / state / f"{task_id}.json"
    if not src.is_file():
        abort(404)
    try:
        data = json.loads(src.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        abort(500, description="could not read the task file")
    data.pop("contextTrimFlag", None)
    cooldown_days = int(os.environ.get("AGENT_MANAGER_CONTEXT_TRIM_SWEEP_KEEP_COOLDOWN_DAYS") or 21)
    until = datetime.now(timezone.utc) + timedelta(days=cooldown_days)
    data["contextTrimKeep"] = {"until": until.isoformat(), "by": "human", "at": datetime.now(timezone.utc).isoformat()}
    data.setdefault("history", []).append({
        "stage": "advisory", "at": datetime.now(timezone.utc).isoformat(),
        "detail": f"context-trim flag dismissed by a human -- keep until {until.date().isoformat()}" + (f" (project {project})" if project else ""),
    })
    src.write_text(json.dumps(data, indent=2), encoding="utf-8")
    return jsonify({"id": task_id, "kept": True, "until": until.isoformat()})


@task_bp.route("/api/task/awaiting-confirm/<task_id>/confirm", methods=["POST"])
def api_task_confirm_delete(task_id):
    """Confirms a delete-containing Group B batch (src/apply-task.js's remaining
    awaiting-confirm gate), moving it from queue/awaiting-confirm/ back into
    queue/approved/ so the next apply-task.sh pass re-runs it for real. Denying instead
    of confirming is just the existing generic archive action above (state='awaiting-
    confirm') -- no separate deny endpoint needed.

    REMOVED 2026-08-22 (Grimmethy: "I'd like to skip the confirm step. We already have a
    manual step for merge to main. This extra step is unnecessary friction."): this
    endpoint used to also stamp adhocApplyConfirmedAt/researchApplyConfirmedAt/
    pipelineSelfFixConfirmedAt/productSpecConfirmedAt, the confirm gates for adhoc/
    research_task/pipeline_self_audit/product_spec real-diff tasks -- apply-task.js no
    longer holds any of those, so none of them should reach queue/awaiting-confirm/ in
    the first place going forward. Left this endpoint's own behavior otherwise unchanged
    (still moves whatever's actually sitting in awaiting-confirm/ back to approved/) so
    it stays correct for the delete-mode gate, and harmless for any already-queued task
    that still happens to carry one of the old fields."""
    from app import queue_dir, read_json_safe
    qdir = queue_dir()
    if not qdir:
        abort(404)
    src = qdir / "awaiting-confirm" / f"{task_id}.json"
    data = read_json_safe(src)
    if not data:
        abort(404)

    now_iso = datetime.now(timezone.utc).isoformat()
    data["deleteConfirmedAt"] = now_iso
    # pipeline_forensics (2026-09-01): its apply's first pass held the ranked root-cause
    # report here for a human read. Confirming it stamps forensicsReportConfirmedAt so the
    # re-run's second pass files the RECOMMENDED FOLLOW-UP FIX as a pipeline-fix candidate
    # (see applyForensicsReport in src/apply-group-a.js).
    if data.get("source") == "pipeline_forensics":
        data["forensicsReportConfirmedAt"] = now_iso
    # pipeline_debrief (2026-09-06): its apply's first pass held the What/So-What/Now-What
    # report here for a human read. Confirming it stamps debriefReportConfirmedAt so the
    # re-run's second pass archives the window's own done/ tasks (see applyDebriefReport in
    # src/apply-group-a.js).
    if data.get("source") in ("pipeline_debrief", "capability_debrief"):  # capability_debrief reuses the same second-pass gate
        data["debriefReportConfirmedAt"] = now_iso
    if data.get("source") == "decompose_design_question":
        data["decomposeQuestionConfirmedAt"] = now_iso

    approved_dir = qdir / "approved"
    approved_dir.mkdir(parents=True, exist_ok=True)
    dest = approved_dir / f"{task_id}.json"
    if dest.exists():
        abort(409, description=f"'{task_id}' already has a task in approved/")
    dest.write_text(json.dumps(data, indent=2), encoding="utf-8")
    src.unlink()
    return jsonify({"id": task_id, "confirmed": True})


def _shared_branch_siblings(qdir, branch, task_id):
    """Live tasks (other than task_id) with work applied to `branch` -- see src/lib/shared-branch.js, the single implementation, run through its CLI.

    Returns {"siblings": [...]} or {"siblings": [], "error": "..."}; the caller keeps the branch on any error (fail safe)."""
    try:
        cli = Path(__file__).resolve().parents[3] / "src" / "shared-branch-siblings.js"
        out = subprocess.run(
            ["node", str(cli), "--pipeline", str(Path(qdir).parent), "--branch", str(branch), "--task", str(task_id)],
            capture_output=True, text=True, timeout=20,
        )
        data = json.loads(out.stdout or "{}")
        if out.returncode != 0 or not isinstance(data, dict):
            return {"siblings": [], "error": data.get("error") if isinstance(data, dict) and data.get("error") else f"exit {out.returncode}"}
        return data
    except Exception as e:  # noqa: BLE001 -- anything unexpected means "unknown", which keeps the branch
        return {"siblings": [], "error": str(e)[:120]}


# Manual requeue sites in this module that say "manually requeued from" (decisions recorded 2026-12-26, HUB redo-split piece):
#   - api_task_requeue, the 'requeued' history note on the fresh pending record: CHANGED. The redo fields are set on the fresh record here,
#     by _rejected_split_reasons below (the same rule as isRejectedSplit in src/chat-task-requeue.js).
#   - api_task_requeue, the _is_apply_only_failure branch (approved/ return): UNCHANGED. It keeps the diff and returns to approved/, so it is not a
#     fresh-record build and must not gain redoSplit.
#   - _record_manual_requeue telemetry calls: UNCHANGED. They record the event and build no record.
# The 'via Chat' requeue in src/chat-task-requeue.js gets the same rule in its own file.
def _rejected_split_reasons(record, state):
    """The reviewers' REJECT reasons for a rejected split that should be split again, or None when the record does not qualify.
    Python port of isRejectedSplit (src/chat-task-requeue.js) with isReviewRejection (src/lib/reject-retry-check.js) and isLeafTask (src/lib/task-leaf.js). Keep them in step.
    Qualifies: blocked/ or needs-clarification/, adhocResolution 'decompose', blockedStage 'review' with no reviewInconclusive, no drafted diff,
    not a leaf (promptContext.decomposedFrom or rescopedFromDecompose), and not a one-file-fix shape. The shape is read from the record's own
    stamped `shape` (the pipeline stamps it in the size gate), not re-classified here, so this port does not carry task-shape.js's regexes.
    Reasons are untruncated and de-duplicated, in the order blockedReason then priorRejectionFeedback."""
    if state not in ("blocked", "needs-clarification") or not isinstance(record, dict):
        return None
    if record.get("adhocResolution") != "decompose":
        return None
    if record.get("blockedStage") != "review" or record.get("reviewInconclusive"):
        return None
    raw_diff = record.get("rawDiff")
    if isinstance(raw_diff, str) and raw_diff.strip():
        return None
    ctx = record.get("promptContext") or {}
    if ctx.get("decomposedFrom") or record.get("rescopedFromDecompose"):
        return None
    shape = record.get("shape") or {}
    if isinstance(shape, dict) and shape.get("class") == "one-file-fix":
        return None
    prior = record.get("priorRejectionFeedback")
    candidates = [record.get("blockedReason")] + (list(prior) if isinstance(prior, list) else [])
    reasons = []
    for r in candidates:
        if isinstance(r, str) and r and r not in reasons:
            reasons.append(r)
    return reasons or None


def _enqueue_dispatch(task_id, qdir, record, event):
    """FF-11: the task just became claimable in qdir's project; give it its dispatch entry (dispatch_enqueue.py, started in the background).
    Never fails the route: the task file is already written."""
    try:
        from dispatch_enqueue import enqueue_task
        enqueue_task(task_id, Path(qdir).parent, premium=bool(isinstance(record, dict) and record.get("premiumPriority") is True), event=event)
    except Exception as exc:  # noqa: BLE001
        from app import logger
        logger.warning("dispatch enqueue (%s) skipped for %s: %s", event, task_id, exc)


def _requeue_pending_in_place(task_id, src, data, qdir, scope, feedback, caller):
    """A pending task is not started: a requeue only records the correction on the record where it lies. Nothing is rebuilt or moved,
    so a hold, continuation fields and any branch named in its history stay as they are."""
    from app import _record_manual_requeue
    now_iso = datetime.now(timezone.utc).isoformat()
    event = {"stage": "requeued", "at": now_iso, "note": "manually requeued from pending/", "caller": caller}
    if feedback is not None:
        prior = data.get("priorRejectionFeedback")
        prior_list = list(prior) if isinstance(prior, list) else ([prior] if isinstance(prior, str) and prior else [])
        data["priorRejectionFeedback"] = prior_list + [feedback]
        event["requeueFeedback"] = feedback
    data.setdefault("history", []).append(event)
    if not src.is_file():
        abort(409, description=f"'{task_id}' left pending/ while this request ran; nothing was changed")
    _write_task_json_atomic(src, data)
    _record_manual_requeue(data, reason_hint="manually requeued from pending/", requeue_writer="operator-manual",
                           pipeline_dir=scope["pipelineDir"] if scope else None)
    return jsonify({"id": task_id, "requeued": True, "partialKept": False, "resumes": "Stays in pending/."})


@task_bp.route("/api/task/<state>/<task_id>/requeue", methods=["POST"])
def api_task_requeue(state, task_id):
    """Manual requeue (Job Status > Blocked/Needs Clarification/Done tabs, per-row button; also the Brain Dump
    tab's "Reopen" action on an archived entry's badge): moves the task back to pending/,
    stripped to the same shape a freshly-generated task has -- every drafting/review/apply
    artifact (blockedReason, doneMarker, ornithVotes, planResponse, implementResponse, etc.)
    is dropped, not carried forward. ornithRejectCount resets to 0 deliberately: a manual
    requeue is a deliberate human do-over, not a continuation of the same automatic retry
    cycle queue-watchdog.ps1's Invoke-RejectRetryCheck already runs for review-stage
    rejections (capped at $MaxOrnithRejectRetries=2) -- carrying the old count forward would
    let a manually-requeued task block again after fewer real attempts than a task hitting
    that cap for the first time gets.

    2026-09-06, real incident: a stacked file-decompose sub-task (seq 2 of 5, sharing one
    branch with its 4 siblings -- see file-decompose-to-hub.js) blocked on a sustained
    Ollama infra outage. Its `stacked` field -- {branch, seq, total}, the ONLY thing that
    ties it back to the shared branch and its position in the sequence -- is a TOP-LEVEL
    task field, not part of promptContext, so the "fresh" rebuild below silently dropped it
    on every requeue: a human clicking Requeue on a stuck stacked sub-task would have
    detached it from its hub, breaking the coordination with no error and no visible sign
    anything was wrong until the wiring step later found the branch missing pieces.
    `dependsOn` (also file-decompose-to-hub.js, and consumed by nextAdhocTask's/
    coordinator-sweep.js's dependency gate) is the identical shape -- a top-level field a
    generic reset has no way to know matters.

    2026-09-06, same requeue, second field: `atomic` (also file-decompose-to-hub.js) was
    STILL being dropped by this same allowlist gap even after the stacked/dependsOn fix
    above -- confirmed live, the requeued sub-task's own local-draft.js pre-split check
    (`!task.atomic`, the guard that exists specifically because "a file-decompose child IS
    the output of a decomposition; re-splitting it loops") saw `atomic: undefined` and let
    the model try to decompose it AGAIN, producing a malformed 2-piece split and blocking a
    second time. `noDecompose` (set alongside `atomic` by the same code, currently unread
    elsewhere but the same coordination-field shape) is preserved too rather than assuming
    it stays unused forever. All four preserved explicitly now, when present, rather than
    trusting this allowlist to anticipate every future coordination field one at a time.

    'archived' is a distinct pseudo-state (not a real QUEUE_STATES member) for a task
    api_task_archive moved to done/_archived_no_action/ -- _task_state_index reports it as
    'archived', not 'done', so this must be handled as a separate lookup path rather than
    falling through to state_dir/task_id.json, which would 404 (real gap found 2026-08-17
    auditing the "always reversible" promise: an archived item couldn't actually be
    un-archived through the UI before this). 2026-08-24: also checks done-archive.js's own
    dated month buckets (queue/done/_archived/<YYYY-MM>/) -- a task the AUTOMATIC daily
    archive pass moved there is just as "archived" and must be just as requeueable as one a
    human moved to _archived_no_action/ by hand; see done-archive.js's own header on the
    same "always reversible" promise this endpoint already exists to uphold."""
    from app import _record_manual_requeue, _repeated_blocker_match, get_active_repo_root, logger, read_json_safe
    requeue_feedback = None
    _requeue_body = request.get_json(silent=True) or {}
    if "feedback" in _requeue_body:
        if not isinstance(_requeue_body["feedback"], str):
            abort(400, description="feedback must be a string")
        requeue_feedback = _clean_requeue_feedback(_requeue_body["feedback"])
    drop_partial = _requeue_body.get("dropPartial", False)
    if not isinstance(drop_partial, bool):
        abort(400, description="dropPartial must be true or false")
    partial_limit = _requeue_body.get("agenticContinuationLimit")
    if partial_limit is not None and (not isinstance(partial_limit, int) or isinstance(partial_limit, bool)):
        abort(400, description="agenticContinuationLimit must be an integer")
    if state not in ("blocked", "needs-clarification", "done", "archived", "adhoc", "pending"):
        abort(400, description="only a blocked, needs-clarification, done, archived, adhoc, or pending task can be requeued")
    qdir, scope = _qdir_for_request(request.get_json(silent=True) or {})   # ?project=<repoRoot>: that registered project's queue, repo and pipeline
    if not qdir:
        abort(404)
    if state == "archived":
        src = qdir / "done" / "_archived_no_action" / f"{task_id}.json"
        if not src.is_file():
            archived_root = qdir / "done" / "_archived"
            if archived_root.is_dir():
                for month_dir in archived_root.iterdir():
                    if not month_dir.is_dir():
                        continue
                    candidate = month_dir / f"{task_id}.json"
                    if candidate.is_file():
                        src = candidate
                        break
    else:
        src = qdir / state / f"{task_id}.json"
    data = read_json_safe(src)
    if not data:
        abort(404)

    # Optional acceptance-criteria override from the operator (blocked requeue route)
    if "acceptanceCriteria" in _requeue_body:
        from acceptance_override import apply_acceptance_override
        status, msg = apply_acceptance_override(
            data, _requeue_body["acceptanceCriteria"], by="operator terminal",
            why=_requeue_body.get("acceptanceReason") or _requeue_body.get("reason"), append_history=lambda t, s, d: t.setdefault("history", []).append({"stage": s, "detail": d, "at": datetime.now(timezone.utc).isoformat()}),
        )
        if status != 200:
            abort(400, description=msg)

    # A needs-clarification task can be sent straight back for a fresh draft -- but only a NON-adhoc one. An adhoc-shaped task lives in
    # queue/adhoc/ (nextAdhocTask only scans there), and this route writes to pending/, which would silently orphan it; those have their
    # own /resolve and /answer routes below. (2026-09-20: a candidate-fulfillment task exhausted its retries on failures that were then
    # fixed, and the only way back was moving its file to blocked/ by hand.)
    if state == "needs-clarification" and (
        data.get("domain") == "adhoc" or data.get("source") in ("manual", "derived_task")
    ):
        # ... unless the caller says the CAUSE of the stall is fixed ({"causeFixed": "<what was fixed>"}): then there is no question left to answer and the task
        # goes back to adhoc/ for a fresh draft, the same move /answer makes (see _requeue_adhoc_cause_fixed).
        _cause = _requeue_body.get("causeFixed")
        if isinstance(_cause, str) and _cause.strip():
            return _requeue_adhoc_cause_fixed(task_id, src, data, _cause.strip()[:600], qdir, scope, requeue_feedback=requeue_feedback)
        abort(400, description=(
            "this is an adhoc-shaped task -- send it back with the file-path picker (/resolve) or the answer box (/answer), "
            "which put it where the adhoc lane claims it; a plain requeue would strand it in pending/"
        ))

    if state in ("blocked", "needs-clarification") and not (request.get_json(silent=True) or {}).get("force"):
        repeat = _repeated_blocker_match(data)
        if repeat:
            abort(409, description=(
                "This task's rejection looks like the same underlying problem as an "
                f"earlier attempt: \"{repeat[:220]}\" -- redrafting alone hasn't fixed "
                "this before and likely won't now without a real change. Diagnose the "
                "actual root cause first (or confirm you already have), then requeue "
                "again to proceed anyway."
            ))

    # circuitBreaker (set by src/review-task.js when the fact-check rejection counter trips): a manual requeue would redo
    # the same failing work, so refuse here. This runs before any branch handling or write to queue/pending/, so the task
    # file stays in queue/blocked/. A missing or non-True field is a no-op.
    if data.get("circuitBreaker") is True:
        return jsonify({"error": "circuit_breaker"}), 409

    if state == "pending":
        if data.get("pinnedWorker"):
            abort(409, description=f"'{task_id}' is pinned to {data.get('pinnedWorker')}; unpin it before requeueing")
        return _requeue_pending_in_place(task_id, src, data, qdir, scope, requeue_feedback, _caller_name(_requeue_body))

    # 2026-11-30 (SAW three times in one day): a carried task whose apply failed kept its rawDiff
    # across requeue only when the failure was at apply AND the record carried a reviewed diff
    # (localVerdict 'approved' with two real votes). Otherwise the rawDiff was cleared and the task
    # went to pending/drafting, losing the approved result and forcing a full redraft from title.
    # Rule: if blockedStage == 'apply' AND the record has rawDiff AND isApprovedRecord, keep rawDiff
    # and go back to approved/ so apply is tried again (not pending/drafting).
    partial_decision = _partial_work_decision(data, partial_limit, drop_partial) if state == "blocked" else "none"
    # A correction sent with an apply-failed record: the stored diff is not re-approved. It is archived into the draft-started history detail and
    # cleared from the record, and the task takes the normal redraft path below (pending/), which writes the correction. No requeued_with_diff
    # event and no approved/ write happens for this case. Clearing rawDiff makes _is_apply_only_failure false for the block after this one.
    if _is_apply_only_failure(data) and requeue_feedback is not None:
        _archived_diff = data.pop("rawDiff", "")
        _redraft_history = list(data.get("history") or [])
        _redraft_history.append({
            "stage": "draft-started",
            "at": datetime.now(timezone.utc).isoformat(),
            "detail": (
                f"correction-redraft: apply failed ({data.get('blockedReason') or 'no reason recorded'}); "
                "the stored diff was not re-applied and is archived here. Archived rawDiff:\n"
                + str(_archived_diff)
            ),
        })
        data["history"] = _redraft_history
    if _is_apply_only_failure(data):
        _now = datetime.now(timezone.utc).isoformat()
        _history = list(data.get("history") or [])
        _history.append({
            "stage": "requeued_with_diff",
            "at": _now,
            "detail": "Apply failed on an approved record with rawDiff -- keeping diff and returning to approved/ for re-apply.",
        })
        # Strip the apply-failure state so the next apply pass does not re-detect it as blocked.
        for _k in ("blockedReason", "blockedStage"):
            data.pop(_k, None)
        dest = qdir / "approved" / f"{task_id}.json"
        dest.parent.mkdir(parents=True, exist_ok=True)
        if dest.exists():
            abort(409, description=f"'{task_id}' already has a task in approved/")
        _history.extend(_partial_work_events(task_id, qdir, data, partial_decision, _now))
        if partial_decision in ("drop", "dismiss_limit", "dismiss_no_limit"):
            for _f in _PARTIAL_WORK_FIELDS:
                data.pop(_f, None)
        _carry_premium_fields(src, data)
        data["history"] = _history
        dest.write_text(json.dumps(data, indent=2), encoding="utf-8")
        src.unlink()
        _record_manual_requeue(data, reason_hint="apply-failed approved record, diff carried", requeue_writer="manual", pipeline_dir=scope["pipelineDir"] if scope else None)
        return jsonify({"id": task_id, "requeued": True, "to": "approved", "diffCarried": True})

    # If this task was already applied to a branch that never merged (task-disposition.js's
    # 'pending-merge' -- an agent/<id> branch exists, ahead of main, unmerged), a requeue is
    # about to redo the same work from scratch on a FRESH branch, so the old one is now
    # abandoned, not merely forgotten. Without this, this endpoint silently orphaned the
    # prior branch: it stayed pushed to GitHub, unmerged, with no PR and no record anywhere
    # that a later attempt superseded it. Confirmed live 2026-09-13:
    # adhoc-add-spec-comment-at-call-site-in-src-local-draft-js-1789232601161-1's
    # forbidden-path-gate-blocked branch sat dangling until a human noticed and deleted it
    # by hand. Guarded on terminalDisposition != 'merged' so a task record that (rarely)
    # reached done/ with its branch already merged is never touched.
    if data.get("terminalDisposition") != "merged":
        applied_branch = None
        for ev in reversed(data.get("history") or []):
            if isinstance(ev, dict) and ev.get("stage") == "applied" and ev.get("detail"):
                applied_branch = ev["detail"]
                break
        # A branch other live work sits on (a hub's shared branch) is KEPT: deleting it destroyed the siblings' approved, unmerged commits (HUB0018-01,
        # 2026-10-07; src/lib/shared-branch.js is the single implementation, reached through its CLI). A failing check also keeps the branch -- a stale
        # pushed branch is the cheap mistake, a deleted shared one the expensive one. The redraft stacks on top of the kept branch.
        shared = {"siblings": []}
        if applied_branch:
            shared = _shared_branch_siblings(qdir, applied_branch, task_id)
            if shared.get("error"):
                # One retry: a single timed-out or failed check (a busy disk) must not decide the requeue on its own.
                shared = _shared_branch_siblings(qdir, applied_branch, task_id)
            if shared.get("error"):
                # Refused before any write or branch removal: the record stays where it is and the caller can send the task back again.
                return jsonify({"ok": False, "id": task_id, "reason": f"sibling check failed twice for {applied_branch}: {shared['error']}; nothing was changed, try again"}), 503
        if applied_branch and (shared.get("error") or shared.get("siblings")):
            why = (f"sibling check failed ({shared['error']})" if shared.get("error")
                   else "shared with " + ", ".join(s["id"] for s in shared["siblings"]))
            data.setdefault("history", []).append({
                "stage": "branch-kept", "at": datetime.now(timezone.utc).isoformat(),
                "detail": f"requeue kept {applied_branch}: {why}; the redraft stacks on it",
            })
        elif applied_branch:
            from app import _invalidate_branch_cache, _run_git
            repo_root = scope["repoPath"] if scope else get_active_repo_root()
            repo_root = Path(repo_root) if repo_root else None
            if repo_root:
                try:
                    _run_git(["push", "origin", "--delete", applied_branch], repo_root)
                    from branch_removals import record_branch_removal
                    record_branch_removal(qdir, applied_branch, "superseded-by-requeue", task_id=task_id,
                                          detail=f"requeued from {state}/", actor="dashboard-requeue")
                except RuntimeError as e:
                    # Non-fatal, same reasoning as api_git_merge_branch's own post-merge
                    # branch delete -- already gone, never actually pushed, or a transient
                    # network error are all fine; the requeue itself must not fail here.
                    logger.warning(
                        "Non-fatal: could not delete superseded branch %r for requeued task %r: %s",
                        applied_branch, task_id, e,
                    )
                if scope:
                    import branch_projects
                    branch_projects.after_action(scope)
                else:
                    _invalidate_branch_cache()
            abandon_iso = datetime.now(timezone.utc).isoformat()
            abandon_detail = f"superseded by a manual requeue from {state}/; prior branch {applied_branch} deleted"
            data.setdefault("history", []).append({
                "stage": "abandoned", "at": abandon_iso, "detail": abandon_detail,
            })
            data["terminalDisposition"] = "abandoned"
            # NOT closing out task-logs/<id>.json here (contrast api_git_merge_branch's
            # 'merged' handling): that file is committed only on the task's OWN branch, and
            # for an unmerged branch it was never on <main> to begin with -- there is
            # nothing on disk in this checkout to update. task-log-reconcile.js's own
            # 'abandoned' disposition (see task-disposition.js's header) has the identical
            # scope: it marks the queue/ record, it does not retroactively rescue a
            # never-merged branch's task-log onto main.

    if state == "adhoc":
        # An adhoc piece moves to pending/ only when every dependsOn is finished by the lanes' own rule (src/dependency-release.js). Otherwise the
        # feedback is stored in place and the task stays in adhoc/ with a requeue-held history event naming the unmet dependencies.
        import dependency_rule
        deps = [str(d) for d in (data.get("dependsOn") or [])]
        try:
            answers = dependency_rule.released(qdir.parent, deps, scope["repoRoot"] if scope else get_active_repo_root())
        except RuntimeError as e:
            logger.warning("requeue of %r: cannot check dependencies: %s", task_id, e)
            abort(503, description=f"cannot check dependencies, nothing was changed: {e}")
        unmet = [d for d in deps if not answers.get(d)]
        if unmet:
            if requeue_feedback is not None:
                prior = data.get("priorRejectionFeedback")
                prior_list = list(prior) if isinstance(prior, list) else ([prior] if isinstance(prior, str) and prior else [])
                data["priorRejectionFeedback"] = prior_list + [requeue_feedback]
            hist = list(data.get("history") or [])
            hist.append({"stage": "requeue-held", "at": datetime.now(timezone.utc).isoformat(), "detail": "dependsOn not merged yet: " + ", ".join(str(d) for d in unmet)})
            data["history"] = hist
            src.write_text(json.dumps(data, indent=2), encoding="utf-8")
            return jsonify({"id": task_id, "requeued": False, "status": "held-in-adhoc", "unmet": unmet})
    pending_dir = qdir / "pending"
    pending_dir.mkdir(parents=True, exist_ok=True)
    dest = pending_dir / f"{task_id}.json"
    if dest.exists():
        abort(409, description=f"'{task_id}' already has a task in pending/")

    now_iso = datetime.now(timezone.utc).isoformat()
    # history must never be replaced -- it's the one append-only, complete log of
    # everything that happened to this task (see task-history.js and AGENTS.md's task-log
    # section), and a manual requeue is exactly the kind of step whose OWN reason (plus
    # whatever blockedReason/priorRejectionFeedback drove it) needs to survive in that log,
    # not vanish the moment the task starts its next draft cycle. Root-caused live
    # 2026-09-12: this endpoint used to stamp a brand-new one-entry array here, discarding
    # every prior event -- including the real blockedReason a `blocked` history event
    # already carried -- for observability-fix-ac-158 and others, so the ONLY trace left
    # of why a task ever blocked was this note's bare "manually requeued from blocked/".
    old_history = data.get("history")
    history = list(old_history) if isinstance(old_history, list) else []
    history.append({
        "stage": "requeued",
        "at": now_iso,
        "note": f"manually requeued from {state}/",
        "caller": _caller_name(_requeue_body),
        # The exact fields a fresh rebuild used to drop silently -- carried into the log
        # entry itself so they're never lost even though the rebuilt task below won't
        # carry them forward as live working state.
        "blockedReasonAtRequeue": data.get("blockedReason"),
        "priorRejectionFeedbackAtRequeue": data.get("priorRejectionFeedback"),
    })
    for _ev in _partial_work_events(task_id, qdir, data, partial_decision, now_iso):
        history.append(_ev)
    fresh = {
        "id": data.get("id", task_id),
        "domain": data.get("domain"),
        "source": data.get("source"),
        "title": data.get("title"),
        "promptContext": data.get("promptContext"),
        "status": "pending",
        "createdAt": data.get("createdAt", now_iso),
        "history": history,
    }
    # Coordination fields (see this endpoint's own docstring) -- never part of the
    # drafting/review/apply history this reset is meant to clear, so always carried over
    # verbatim when present rather than silently dropped.
    if "stacked" in data:
        fresh["stacked"] = data["stacked"]
    if "dependsOn" in data:
        fresh["dependsOn"] = data["dependsOn"]
    if "prerequisiteHubs" in data:
        fresh["prerequisiteHubs"] = data["prerequisiteHubs"]
    if "atomic" in data:
        fresh["atomic"] = data["atomic"]
    if "noDecompose" in data:
        fresh["noDecompose"] = data["noDecompose"]
    # Premium / human-queue fields (2026-11-15, mirrors chat-task-requeue.js:134-141):
    # these are set by Chat / CLI / execute.js and must survive the reset. Losing them
    # on requeue was silently downgrading priority for tasks that a human or a
    # premium-priority path had explicitly marked -- the same bug the JS path already
    # fixed.
    if "humanQueued" in data:
        fresh["humanQueued"] = data["humanQueued"]
    if "premiumPriority" in data:
        fresh["premiumPriority"] = data["premiumPriority"]
    if "premiumSetBy" in data:
        fresh["premiumSetBy"] = data["premiumSetBy"]
    if "premiumSetAt" in data:
        fresh["premiumSetAt"] = data["premiumSetAt"]
    # Feature Forge link (FF-1/1e): without it a requeued task loses its feature and ranks as unranked.
    if "featureSlug" in data:
        fresh["featureSlug"] = data["featureSlug"]
    if "kind" in data:
        fresh["kind"] = data["kind"]
    if "blocks" in data:
        fresh["blocks"] = data["blocks"]
    if "severity" in data:
        fresh["severity"] = data["severity"]
    # Acceptance-criteria replacement record (acceptance_override.py): top-level, never in promptContext,
    # so the old list is kept on the record without reaching the reviewer or the planner.
    if "acceptanceCriteriaReplaced" in data:
        fresh["acceptanceCriteriaReplaced"] = data["acceptanceCriteriaReplaced"]
    if "setAside" in data:
        fresh["setAside"] = data["setAside"]
    if partial_decision == "keep":
        for _f in _PARTIAL_WORK_FIELDS:
            if _f in data:
                fresh[_f] = data[_f]
    # Blocked requeue (requeue_continuation.plan_blocked_requeue decides what is kept): the continuation fields come from the plan
    # alone, so a fresh requeue never carries the old partial diff forward, and the discarded diff is recorded in history with its stamp.
    blocked_plan = None
    if state == "blocked":
        try:
            from routes.requeue_continuation import plan_blocked_requeue
        except ImportError:
            from requeue_continuation import plan_blocked_requeue
        blocked_plan = plan_blocked_requeue(data, requeue_feedback or "", _requeue_body.get("fresh", False))
        for _f in _PARTIAL_WORK_FIELDS:
            fresh.pop(_f, None)
        if partial_decision in ("drop", "dismiss_limit"):
            # An explicit drop or a spent continuation limit overrides the plan: nothing is carried.
            blocked_plan["partialKept"] = False
        else:
            fresh.update(blocked_plan["fields"])
        for _h in blocked_plan["history"]:
            history.append(dict(_h, at=now_iso))
    # Fresh read of the source file to ensure premium fields are preserved even if
    # something between the initial read and this write modified the in-memory copy.
    # This is the defensive pattern: re-read the file to get the canonical current
    # values, then copy the premium fields from that fresh read.
    current_src = read_json_safe(src) or {}
    if "premiumPriority" in current_src:
        fresh["premiumPriority"] = current_src["premiumPriority"]
    if "premiumSetBy" in current_src:
        fresh["premiumSetBy"] = current_src["premiumSetBy"]
    if "premiumSetAt" in current_src:
        fresh["premiumSetAt"] = current_src["premiumSetAt"]
    if requeue_feedback is not None:
        if state == "blocked":
            # A person's correction on a blocked requeue is a mark, not a rejection reason the lane must not repeat.
            # `by`: the route has no per-request identity (no session user, no body field); the only identity it
            # uses is the literal "operator terminal" passed to the acceptance override, so reuse that.
            # The lane reader of priorCorrections arrives in a later step; the text also stays in the requeued history event.
            corrections = data.get("priorCorrections")
            corrections = list(corrections) if isinstance(corrections, list) else []
            corrections.append({"text": requeue_feedback, "by": REQUEUE_CORRECTION_BY, "at": now_iso})
            fresh["priorCorrections"] = corrections
        else:
            # Array of strings: absent -> [feedback]; list -> appended; legacy non-empty string -> wrapped first. Readers are unchanged.
            prior = data.get("priorRejectionFeedback")
            if isinstance(prior, list):
                prior_list = list(prior)
            elif isinstance(prior, str) and prior:
                prior_list = [prior]
            else:
                prior_list = []
            fresh["priorRejectionFeedback"] = prior_list + [requeue_feedback]
        for ev in reversed(fresh.get("history") or []):
            if isinstance(ev, dict) and ev.get("stage") == "requeued":
                ev["requeueFeedback"] = requeue_feedback
                break
    # A rejected split is redone with the reviewers' reasons (src/lib/draft-context.js reads redoSplit), not built whole. The typed feedback was
    # already cleaned and capped (2000 chars) by _clean_requeue_feedback at the top of this route, so it is appended as-is after the reasons.
    redo_reasons = _rejected_split_reasons(data, state)
    if redo_reasons:
        fresh["redoSplit"] = True
        fresh["priorRejectionFeedback"] = redo_reasons + ([requeue_feedback] if requeue_feedback else [])
    try:
        dest.write_text(json.dumps(fresh, indent=2), encoding="utf-8")
    except (OSError, TypeError, ValueError) as e:
        abort(500, description=f"requeue of '{task_id}' failed, the record was not moved: {e}")
    src.unlink()
    _record_manual_requeue(data, reason_hint=f"manually requeued from {state}/", requeue_writer="operator-manual",
                           pipeline_dir=scope["pipelineDir"] if scope else None)
    _enqueue_dispatch(task_id, qdir, fresh, "requeue")
    if blocked_plan is not None:
        return jsonify({"id": task_id, "requeued": True, "partialKept": blocked_plan["partialKept"], "resumes": blocked_plan["resumes"]})
    return jsonify({"id": task_id, "requeued": True, "partialKept": False, "resumes": "Starts from a clean worktree."})


@task_bp.route("/api/task/needs-clarification/<task_id>/resolve", methods=["POST"])
def api_task_resolve_clarification(task_id):
    """Moves a held task from queue/needs-clarification/ into queue/adhoc/ (NOT
    queue/pending/ -- unlike requeue above, this is an adhoc-domain task, and
    nextAdhocTask() only ever scans queue/adhoc/; landing it in pending/ the way requeue
    does would silently orphan it) so local-worker.sh can finally claim and draft it.
    Body: {"paths": [...]}  -- the file path(s) the user picked (from the 'ambiguous'
    candidates, or hand-typed for a 'no-match' case) become promptContext.prefetchedPaths;
    an empty/omitted paths list means "proceed with no prefetch at all," a deliberate
    choice, not an error."""
    from app import _record_manual_requeue, read_json_safe
    body = request.get_json(silent=True) or {}
    qdir, scope = _qdir_for_request(body)
    if not qdir:
        abort(404)
    src = qdir / "needs-clarification" / f"{task_id}.json"
    data = read_json_safe(src)
    if not data:
        abort(404)

    paths = body.get("paths")
    if paths and isinstance(paths, list):
        data.setdefault("promptContext", {})["prefetchedPaths"] = [str(p) for p in paths]
    _clean_slate_for_fresh_adhoc_attempt(data)

    adhoc_dir = qdir / "adhoc"
    adhoc_dir.mkdir(parents=True, exist_ok=True)
    dest = adhoc_dir / f"{task_id}.json"
    if dest.exists():
        abort(409, description=f"'{task_id}' already has a task in adhoc/")
    _carry_premium_fields(src, data)
    dest.write_text(json.dumps(data, indent=2), encoding="utf-8")
    src.unlink()
    _record_manual_requeue(data, reason_hint="needs-clarification resolved via the file-path picker", requeue_writer="operator-manual", pipeline_dir=scope["pipelineDir"] if scope else None)
    _enqueue_dispatch(task_id, qdir, data, "needs-clarification resolved")
    return jsonify({"id": task_id, "resolved": True, "prefetchedPaths": data.get("promptContext", {}).get("prefetchedPaths")})


_FILES_LINE_RE = re.compile(r"^Files:[ \t]*(\S[^\r\n]*)$", re.IGNORECASE | re.MULTILINE)


def replace_files_line(raw_text, answer):
    """(new_raw_text, replaced) -- mirrors replaceFilesLine in src/chat-task-requeue.js (2026-10-30). The LAST `Files:` line of the answer
    replaces the FIRST `Files:` line of the task text, because src/adhoc-diff-sanity.js extractDeclaredFiles reads only the first one and every
    guard trusts it. replaced is None or {"old": str, "new": str}. Nothing changes when the answer has no such line, when the task text has no
    earlier one, or when the value is unchanged."""
    text = raw_text or ""
    found = _FILES_LINE_RE.findall(answer or "")
    if not found:
        return text, None
    new = found[-1].strip()
    earlier = _FILES_LINE_RE.search(text)
    if not earlier:
        return text, None
    old = earlier.group(1).strip()
    if old == new:
        return text, None
    return text[:earlier.start()] + f"Files: {new}" + text[earlier.end():], {"old": old, "new": new}


DELIVERABLE_MOVED_STAGE = "deliverable-moved"
_MOVED_DELIVERABLE_RE = re.compile(r"queue\s+(?P<what>.+?)\s+separately\s+in\s+(?P<repo>[\w.\-/]+)", re.IGNORECASE)


def find_moved_deliverables(answer, registry):
    """List of {"what", "repo", "resolved"} for each 'queue <what> separately in <repo>' phrase in the answer.
    resolved is True only when the repo matches a registered project (_registered_project_entry); unknown repos are kept with resolved False."""
    moved = []
    for line in (answer or "").splitlines():
        for m in _MOVED_DELIVERABLE_RE.finditer(line):
            repo = m.group("repo")
            moved.append({"what": m.group("what").strip(), "repo": repo, "resolved": _registered_project_entry(repo, registry) is not None})
    return moved


@task_bp.route("/api/task/needs-clarification/<task_id>/answer", methods=["POST"])
def api_task_answer_clarification(task_id):
    """Multiple-choice / free-text answer for a 'design-decision' held task -- Grimmethy,
    2026-08-24: "we could build in some multiple choice options into the task log
    including an 'other:' option that the user could fill in without ever starting a chat
    session... reduce the friction caused by pausing the pipeline to set up a chat."
    Distinct from /resolve above (that one's for the file-path picker's 'ambiguous'/
    'no-match' shape); this is for nc.reason == 'design-decision', where the answer is a
    human decision folded into the task's own instructions -- same text shape a Discuss
    session's transcript already gets folded in as (see api_discuss_end's needs-
    clarification branch), just without ever opening a session.
    Body: {"answer": "<free text, or the clicked option's label+description>"}."""
    from app import _record_manual_requeue, read_json_safe, read_project_registry
    from clarification_text import OWNER_SCREEN, chat_answer_block
    body = request.get_json(silent=True) or {}

    # Extract project name using clear multi-line logic to avoid malformed ternary
    if isinstance(body, dict) and "project" in body:
        project_name = body["project"]
    else:
        project_name = request.args.get("project")
    
    # Validate project name against registered projects (label, repoRoot, or the same directory spelled another way) and look the queue up by the REGISTERED root
    registered_root = None
    if project_name:
        registered_projects = read_project_registry()
        entry = _registered_project_entry(project_name, registered_projects)
        if entry is None:
            valid_labels = [p.get("label", "") for p in registered_projects if isinstance(p, dict)]
            abort(400, description=f"unknown project '{project_name}' -- valid projects: {', '.join(valid_labels) or '(none registered)'}")
        registered_root = entry.get("repoRoot")

    qdir, scope = _qdir_for_request(body, project=registered_root)
    if not qdir:
        abort(404)
    src = qdir / "needs-clarification" / f"{task_id}.json"
    data = read_json_safe(src)
    if not data:
        abort(404)

    answer = (body.get("answer") or "").strip()
    if not answer:
        abort(400, description="answer is required")

    # Optional acceptance-criteria override from the operator (answer route)
    if "acceptanceCriteria" in body:
        from acceptance_override import apply_acceptance_override
        status, msg = apply_acceptance_override(
            data, body["acceptanceCriteria"], by="operator terminal",
            why=body.get("acceptanceReason"), append_history=lambda t, s, d: t.setdefault("history", []).append({"stage": s, "detail": d, "at": datetime.now(timezone.utc).isoformat()}),
        )
        if status != 200:
            abort(400, description=msg)

    # Persist the answer on the task record (needsClarification.answer field)
    if "needsClarification" not in data:
        data["needsClarification"] = {}
    data["needsClarification"]["answer"] = answer
    data["needsClarification"]["answeredAt"] = datetime.now(timezone.utc).isoformat()

    data.setdefault("promptContext", {})
    # A `Files:` line in the answer REPLACES the task's stale first one (same rule as the chat answer), so the guards read the corrected paths.
    prior, files_replaced = replace_files_line(data["promptContext"].get("rawText", ""), answer)
    decision = (
        f"HUMAN DESIGN DECISION (answered directly from the Needs Clarification "
        f"picker, {datetime.now(timezone.utc).isoformat()}):\n{answer}\n"
        f"This answer resolves the open question(s) above -- implement against it "
        f"directly rather than re-asking for clarification."
    )
    # Whose words these are: only the owner's screen says so. A chat or a session may name itself ("by"); without a name it is still a chat's.
    owner = body.get("from") == OWNER_SCREEN
    sender = body.get("by") or body.get("caller")
    data["needsClarification"]["answeredBy"] = "owner" if owner else str(sender or "unnamed sender")[:60]
    if not owner:
        decision = chat_answer_block(answer, datetime.now(timezone.utc).isoformat(), sender)
    has_request = isinstance(prior, str) and bool(prior.strip())
    prior_feedback = data.get("priorRejectionFeedback")
    if has_request:
        data["promptContext"]["rawText"] = prior + "\n\n" + decision
    _clean_slate_for_fresh_adhoc_attempt(data)
    if not has_request:
        # An empty request: the answer must not become the whole request. rawText stays empty; the decision goes to priorRejectionFeedback.
        data["promptContext"]["rawText"] = prior
        if prior_feedback is None:
            entries = []
        elif isinstance(prior_feedback, str):
            entries = [prior_feedback]
        else:
            entries = list(prior_feedback)
        entries.append(decision)
        data["priorRejectionFeedback"] = entries
    if files_replaced:
        data.setdefault("history", []).append({
            "stage": "files-line-replaced", "at": datetime.now(timezone.utc).isoformat(),
            "detail": f'Files line replaced by the answer: "{files_replaced["old"]}" -> "{files_replaced["new"]}"',
        })
    data.setdefault("history", []).append({
        "stage": "needs-clarification-resolved", "at": datetime.now(timezone.utc).isoformat(),
        "caller": _caller_name(body),
        "detail": "Answered directly from the dashboard's multiple-choice/Other picker -- requeued to adhoc/ for a fresh draft pass.",
    })
    # Work the answer moved to another repo: record each one on the history (append-only) so it is filed or named as unfiled.
    moved = find_moved_deliverables(answer, read_project_registry())
    for m in moved:
        suffix = " (not filed: follow-up needed)" if m["resolved"] else " (repo not registered: nobody has filed it)"
        data["history"].append({
            "stage": DELIVERABLE_MOVED_STAGE, "at": datetime.now(timezone.utc).isoformat(),
            "detail": f"{m['what']} -> {m['repo']}" + suffix,
        })
    data["promptContext"]["movedDeliverables"] = moved

    adhoc_dir = qdir / "adhoc"
    adhoc_dir.mkdir(parents=True, exist_ok=True)
    dest = adhoc_dir / f"{task_id}.json"
    if dest.exists():
        abort(409, description=f"'{task_id}' already has a task in adhoc/")
    _carry_premium_fields(src, data)
    dest.write_text(json.dumps(data, indent=2), encoding="utf-8")
    src.unlink()
    _record_manual_requeue(data, reason_hint=f"needs-clarification answered from the picker: {answer[:200]}", requeue_writer="operator-manual", pipeline_dir=scope["pipelineDir"] if scope else None)
    _enqueue_dispatch(task_id, qdir, data, "needs-clarification answered")
    return jsonify({"id": task_id, "answered": True, "movedDeliverables": moved})


@task_bp.route("/api/task/needs-clarification/<task_id>/done", methods=["POST"])
def api_task_mark_done_clarification(task_id):
    """Manual "mark as done" for a held needs-clarification task (Job Status > Needs
    Clarification, 2026-08-17: "I found entries here that have been fully resolved"): unlike
    Reject/archive above, which files it under done/_archived_no_action/ (a nested folder
    api_queue_state() never lists, and taskIdExistsInQueue() never checks, so the underlying
    item is silently freed up for reconsideration), this writes queue/done/<id>.json directly
    -- the same path a real apply-pass completion uses -- so it shows up in the Done tab and
    taskIdExistsInQueue() correctly treats it as already handled, matching what the user is
    telling us: the work is genuinely finished, not merely dismissed.

    2026-09-19, [[ghost-in-the-machine]] incident (concept-ghost-in-the-machine-0dbeea):
    this route used to move the file into done/ without ever stamping `status` or
    `terminalDisposition`, and appended a malformed history entry (`{"status": ...}`
    instead of every other event's `{"stage": ...}` shape). The record's own top-level
    `status` field stayed whatever it was before (usually 'blocked'), directly
    contradicting the folder it now lived in -- and with no `terminalDisposition` and no
    `mergedAt`, task-sources.js's isDependencySatisfied() (which only recognizes those two
    signals) could NEVER be satisfied by it. Confirmed live: two real tasks sat completely
    untouched for 6-9 days, silently waiting on a `dependsOn` edge that named exactly this
    kind of manually-"done"-but-unstamped task -- a merge that was never going to happen,
    because the "prerequisite" never produced any code the pipeline could track in the
    first place. A human correctly resolving a stuck task by hand still has to leave the
    record in a state every OTHER deterministic consumer can actually read, or the manual
    action just relocates the ghost instead of exorcising it. `terminalDisposition:
    'noop'` is the closest existing, already-understood signal for "no code is coming
    from this specific record, but the need is considered met" -- exactly what
    isDependencySatisfied's own new no-code-coming check now looks for (see its comment).
    """
    from app import read_json_safe
    qdir, _scope = _qdir_for_request(request.get_json(silent=True) or {})
    if not qdir:
        abort(404)
    src = qdir / "needs-clarification" / f"{task_id}.json"
    data = read_json_safe(src)
    if not data:
        abort(404)

    now_iso = datetime.now(timezone.utc).isoformat()
    data["doneMarker"] = "manually marked done from Needs Clarification"
    data["status"] = "done"
    data["terminalDisposition"] = "noop"
    data.setdefault("history", []).append({
        "stage": "noop", "at": now_iso,
        "detail": "manually marked done from needs-clarification/ (operator override -- no code produced, need considered met)",
    })

    done_dir = qdir / "done"
    done_dir.mkdir(parents=True, exist_ok=True)
    dest = done_dir / f"{task_id}.json"
    if dest.exists():
        abort(409, description=f"'{task_id}' already has a task in done/")
    dest.write_text(json.dumps(data, indent=2), encoding="utf-8")
    src.unlink()
    return jsonify({"id": task_id, "done": True})


@task_bp.route("/api/task/approved/<task_id>/apply", methods=["POST"])
def api_task_apply(task_id):
    """Manual per-task apply. It used to shell out to src/apply-runner.ps1 -TaskId <id> (a Windows one-shot mode); that script is retired and
    scripts/apply-task.sh has no single-task mode (it applies every approved task), so this answers 501 and the apply loop (scripts/apply-loop.sh)
    applies the task on its next tick. The task must still be in approved/."""
    from app import queue_dir
    qdir = queue_dir()
    if not qdir:
        abort(404)
    if not (qdir / "approved" / f"{task_id}.json").is_file():
        abort(404, description=f"'{task_id}' not found in approved/")
    return jsonify({"id": task_id, "applied": False, "reason": "manual per-task apply is retired with the Windows runner; the apply loop applies approved tasks on its next tick"}), 501


@task_bp.route("/api/task/needs-clarification/<task_id>/discuss/latest", methods=["GET"])
def api_needs_clarification_discuss_latest(task_id):
    """Held-task counterpart to the brain-dump/second-brain discuss/latest checks above --
    same "don't silently start a duplicate" reasoning."""
    from app import get_pipeline_dir
    pipeline_dir = get_pipeline_dir()
    if not pipeline_dir:
        abort(500, description="no active project configured")
    from discuss_sessions import latest_session_for_subject
    session = latest_session_for_subject(pipeline_dir, task_id)
    return jsonify(session)


@task_bp.route("/api/task/needs-clarification/<task_id>/discuss/start", methods=["POST"])
def api_needs_clarification_discuss_start(task_id):
    """"Rather than inputting a file path manually we should open a 'discuss' to get more
    information about the task itself" -- the actual ask. Starts a conversation about a
    held queue/needs-clarification/ task, using its rawText as the subject. Ending it
    (see api_discuss_end's 'needs-clarification' branch) reopens the task for a fresh
    path_prefetch_resolve attempt with the enriched text, rather than just leaving a
    human to manually resolve it with no more information than they started with."""
    from app import _call_discuss, _discuss_provider_args, get_active_grep_dirs, get_active_repo_root, get_pipeline_dir, instances_dir, queue_dir, read_json_safe
    qdir = queue_dir()
    if not qdir:
        abort(500, description="no active project configured")
    held_path = qdir / "needs-clarification" / f"{task_id}.json"
    held = read_json_safe(held_path)
    if not held:
        abort(404)
    pipeline_dir = get_pipeline_dir()
    if not pipeline_dir:
        abort(500, description="no active project configured")
    subject_text = (held.get("promptContext") or {}).get("rawText") or held.get("title") or ""
    from discuss_sessions import start_session
    provider, model, effort = _discuss_provider_args()
    session = _call_discuss(start_session, pipeline_dir, task_id, subject_text, kind="needs-clarification",
                             provider=provider, model=model, effort=effort, repo_root=get_active_repo_root(),
                             grep_dirs=get_active_grep_dirs(), instances_dir=instances_dir())
    return jsonify(session)
