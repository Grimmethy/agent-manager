"""Amend a blocked / needs-clarification task, and insert a piece into a coordinating hub.

Routes:
  POST /api/task/<state>/<task_id>/amend            (state: blocked | needs-clarification)
  POST /api/task/pending/<task_id>/correct-criteria  (operator correction of acceptance criteria)
  POST /api/hub/<hub_id>/insert-piece                (exactly one of before / after)
"""
import json
import os
import subprocess
import tempfile
from datetime import datetime, timezone
from pathlib import Path

from flask import Blueprint, jsonify, make_response, request
from werkzeug.exceptions import HTTPException

from prerequisite_repoint import moved_files, repoint_dependents

task_amend_bp = Blueprint("task-amend-bp", __name__)

AMEND_STATES = ("blocked", "needs-clarification")
# Unclaimed tasks (no claimedBy) can also be corrected before any lane has picked them up.
UNCLAIMED_STATES = ("adhoc", "pending")
REPO_ROOT = Path(__file__).resolve().parents[3]
HUB_ADD_PIECE = REPO_ROOT / "src" / "hub-add-piece.js"


# ---------------------------------------------------------------------------
# Pending-record criteria correction
# ---------------------------------------------------------------------------
# An operator may need to fix acceptance criteria on a task that is stuck in
# pending/ because every retry replayed the same wrong spec.  The requeue route
# refuses ("already has a task in pending") and /answer only works for
# needs-clarification -- so this is the only in-place correction path that does
# not move the record or reset its retry count.
#
# Refused while a drafting lane is holding the task: the lane is mid-stream on
# the bad spec and the correction would race its output.  The caller must wait
# for the lane to finish (or abandon) before correcting.


def amend_block_format(task_id: str, operator_id: str, text: str, now_iso: str) -> str:
    """Format a dated CORRECTED CRITERIA block for appending to a task's text.

    Defined in one place so the amend route and the lane's prompt builder both
    render the same shape -- the prompt builder only appends the block when the
    task text already contains a CORRECTED CRITERIA marker, so the format must
    be parseable by both sides.
    """
    return (
        f"\n---\n"
        f"CORRECTED CRITERIA ({now_iso} by {operator_id})\n"
        f"{text}\n"
        f"---\n"
    )


def _pipeline_queue_dir():
    base = os.environ.get("AGENT_MANAGER_PIPELINE_DIR", "").strip()
    if not base:
        return None
    return Path(base) / "queue"


def _files_line(files):
    return "Files: " + ", ".join(files)


def _apply_amendment(record, raw_text, files, reason, from_state=None, acceptance=None):
    pc = record.setdefault("promptContext", {})
    text = pc.get("rawText", "")
    previous_text = text
    if raw_text:
        text = raw_text
    if files:
        lines = [ln for ln in text.splitlines() if not ln.lstrip().lower().startswith("files:")]
        text = "\n".join(lines).rstrip() + "\n" + _files_line(files)
    pc["rawText"] = text
    # Bypass the repeated-blocker guard for THIS task only (keyed on this record, not on blocker text).
    record["blockedReason"] = None
    record.pop("priorRejectionFeedback", None)
    record["localRejectCount"] = 0
    history = record.setdefault("history", [])
    event = {"stage": "amended", "at": datetime.now(timezone.utc).isoformat(), "reason": reason, "files": files or None}
    if from_state:
        event["from"] = from_state
    if acceptance:
        event["acceptance"] = acceptance
    # Keep the replaced text on the record so a directive line dropped by a rawText amend is never lost silently.
    if previous_text and previous_text != text:
        event["previousRawText"] = previous_text
    history.append(event)
    return record


def _find_lane_holding(qdir: Path, task_id: str):
    """Return the lane instance id that is currently drafting this task, or None.

    A lane holds a task by placing a copy at queue/drafting/<lane-id>/<task-id>.json.
    Pure read, no write -- callers decide whether to refuse or proceed.
    """
    drafting_root = qdir / "drafting"
    if not drafting_root.is_dir():
        return None
    try:
        for lane_dir in drafting_root.iterdir():
            if not lane_dir.is_dir():
                continue
            if (lane_dir / f"{task_id}.json").is_file():
                return lane_dir.name
    except OSError:
        return None
    return None


def _nodes_dir() -> Path:
    # Same resolution as src/node-registry.js nodesDir(): AGENT_MANAGER_NODES_DIR, else $HOME/.local/state/agent-manager/nodes.
    override = os.environ.get("AGENT_MANAGER_NODES_DIR", "").strip()
    if override:
        return Path(override)
    home = os.environ.get("HOME") or str(Path.home())
    return Path(home) / ".local" / "state" / "agent-manager" / "nodes"


def _node_holding(record, task_id):
    """Return (node_id, None) when a node holds the task, (None, "unreadable") when the lease ledger cannot be read,
    and (None, None) when no node holds it. Read only.

    A record stamped leasedTo holds it. Otherwise a row for task_id in leases.json holds it while its state is 'lent'
    and its expiresAt is in the future. An unreadable ledger is a refusal, never read as an empty ledger (P-4).
    """
    leased = record.get("leasedTo")
    if leased:
        return str(leased), None
    ledger = _nodes_dir() / "leases.json"
    if not ledger.exists():
        return None, None
    try:
        data = json.loads(ledger.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None, "unreadable"
    if not isinstance(data, dict):
        return None, "unreadable"
    row = data.get(task_id)
    if row is None:
        return None, None
    if not isinstance(row, dict) or not row.get("nodeId"):
        return None, "unreadable"
    if row.get("state") != "lent":
        return None, None
    try:
        expires = datetime.fromisoformat(str(row.get("expiresAt")).replace("Z", "+00:00"))
    except ValueError:
        return None, "unreadable"
    if expires.tzinfo is None:
        expires = expires.replace(tzinfo=timezone.utc)
    if expires > datetime.now(timezone.utc):
        return str(row["nodeId"]), None
    return None, None


def amend_pending_criteria(task_id: str, operator_id: str, correction_text: str, qdir: Path):
    """Append a dated CORRECTED CRITERIA block to a pending task's text in place.

    Returns (record, error_response) where exactly one of them is None:
      - success: (updated_record, None)
      - not found: (None, (jsonify({...}), 404))
      - lane holds it: (None, (jsonify({...}), 409))
      - empty correction: (None, (jsonify({...}), 400))

    Does NOT move the record, does NOT touch retry_count, does NOT re-trigger
    the requeue route's "already pending" refusal.
    """
    if not correction_text or not correction_text.strip():
        return (None, (jsonify({"ok": False, "error": "correction text is required"}), 400))

    record_file = qdir / "pending" / f"{task_id}.json"
    if not record_file.is_file():
        return (None, (jsonify({"ok": False, "error": f"no task '{task_id}' in pending/"}), 404))

    record = json.loads(record_file.read_text(encoding="utf-8"))

    lane = _find_lane_holding(qdir, task_id)
    if lane:
        return (None, (
            jsonify({
                "ok": False,
                "error": f"task {task_id} is currently being worked on by lane {lane}; amend after the lane completes or abandons the task.",
            }),
            409,
        ))

    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%MZ")
    block = amend_block_format(task_id, operator_id, correction_text.strip(), now_iso)
    pc = record.setdefault("promptContext", {})
    pc["rawText"] = (pc.get("rawText") or "") + block

    record.setdefault("history", []).append({
        "ts": now_iso,
        "actor": operator_id,
        "action": "corrected_criteria",
        "summary": correction_text[:80],
    })

    tmp = record_file.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, record_file)
    return (record, None)


@task_amend_bp.route("/api/task/pending/<task_id>/correct-criteria", methods=["POST"])
def api_task_correct_pending_criteria(task_id):
    """Operator correction of acceptance criteria on a stuck pending task.

    Appends a dated CORRECTED CRITERIA block to the task's promptContext.rawText
    (the text the lane actually reads) and logs a history row.  Does not move
    the record and does not reset retry_count.  Refused with 409 while a drafting
    lane holds the task, because the lane is mid-stream on the bad spec.
    """
    body = request.get_json(silent=True) or {}
    correction = str(body.get("correction") or "").strip()
    operator_id = (body.get("operator") or body.get("operatorId") or "").strip() or "operator"
    if not correction:
        return jsonify({"ok": False, "error": "correction is required"}), 400

    from app import queue_dir as _queue_dir
    qdir = _queue_dir()
    if qdir is None:
        return jsonify({"ok": False, "error": "AGENT_MANAGER_PIPELINE_DIR is not set"}), 500

    record, err = amend_pending_criteria(task_id, operator_id, correction, qdir)
    if err is not None:
        return err
    return jsonify({"ok": True, "id": task_id, "corrected": True, "task": record}), 200


def _find_task_folder(qdir: Path, task_id: str):
    """Return the queue folder name holding <task_id>.json, pending/ first; None if it is in no folder."""
    if (qdir / "pending" / f"{task_id}.json").is_file():
        return "pending"
    if not qdir.is_dir():
        return None
    for folder in sorted(p.name for p in qdir.iterdir() if p.is_dir()):
        if (qdir / folder / f"{task_id}.json").is_file():
            return folder
    return None


def _restore_record(record_file, amended, original):
    """Undo an amendment whose requeue was refused. A record that moved or was changed since by someone else is left alone."""
    try:
        if record_file.read_bytes() != amended:
            return
    except FileNotFoundError:
        return
    tmp = record_file.with_suffix(".json.tmp")
    tmp.write_bytes(original)
    os.replace(tmp, record_file)


def _check_blocks(value):
    """Return (ids, error) for a blocks value: a list of task-id strings, trimmed, empties dropped, duplicates removed.

    Same rules as src/queue-adhoc-task.js: an empty result or a malformed id is an error.
    """
    if not isinstance(value, list) or not all(isinstance(v, str) for v in value):
        return None, "blocks must be a list of task id strings"
    ids = []
    for raw in value:
        tid = raw.strip()
        if not tid:
            continue
        if "/" in tid or "\\" in tid or ".." in tid or any(ch.isspace() for ch in tid):
            return None, f"blocks id '{tid}' is not a valid task id (no '/', '\\', '..' or white space)"
        if tid not in ids:
            ids.append(tid)
    if not ids:
        return None, "blocks must name at least one task id"
    return ids, None


def _diff_file_names(diff_text):
    """File paths named by the '+++ b/<path>' headers of a unified diff, in order, without duplicates."""
    names = []
    for line in str(diff_text or "").splitlines():
        if not line.startswith("+++ "):
            continue
        path = line[4:].strip()
        if path == "/dev/null":
            continue
        if path.startswith("b/"):
            path = path[2:]
        if path and path not in names:
            names.append(path)
    return names


def _listed_files(text):
    """The comma-separated names on the last 'Files:' line of a task text, or None when there is no such line."""
    import re
    found = re.findall(r"(?im)^Files:[ \t]*(.*)$", str(text or ""))
    if not found:
        return None
    items = [item.strip() for item in found[-1].split(",") if item.strip()]
    return items or None


def _settle_partial_work_for_amend(record, files):
    """Pure: decide what an amend does to a blocked continuation's partial work after its Files line was rewritten.

    Returns None when there is nothing to record, otherwise (action, detail) where action is 'keep' or 'drop'.
    'drop' names every file of the partial diff that the new Files line no longer lists. An unparseable Files line,
    or a partial diff with no readable file names, keeps the partial work and says why (wrong drops are the risk).
    """
    if files is None or record.get("isAgenticContinuation") is not True or not record.get("priorPartialDiff"):
        return None
    diff_names = _diff_file_names(record.get("priorPartialDiff"))
    if not diff_names:
        return ("keep", "partial work kept: the partial diff names no file that could be checked against the Files line")
    listed = _listed_files((record.get("promptContext") or {}).get("rawText"))
    if listed is None:
        return ("keep", "partial work kept: the Files line could not be parsed, so the partial diff was not checked against it")
    omitted = [name for name in diff_names if name not in listed]
    if not omitted:
        return None
    return ("drop", "partial work dropped: the Files line no longer lists " + ", ".join(omitted) + " from the partial diff")


def _repoint_after_amend(qdir, task_id, old_files, new_files):
    """Re-point unstarted dependents of the files an amend moved. Returns the outcome dict, or None when nothing moved."""
    moved = moved_files(_files_line(old_files or []), _files_line(new_files or []))
    if not moved:
        return None
    try:
        return repoint_dependents(Path(qdir).parent, task_id, moved)
    except Exception as exc:
        return {"error": str(exc)}


@task_amend_bp.route("/api/task/<state>/<task_id>/amend", methods=["POST"])
def api_task_amend(state, task_id):
    if state not in AMEND_STATES and state not in UNCLAIMED_STATES:
        return jsonify({"ok": False, "error": f"amend is only allowed for blocked or needs-clarification, not {state}"}), 400
    body = request.get_json(silent=True) or {}
    reason = str(body.get("reason") or "").strip()
    raw_text = body.get("rawText")
    files = body.get("files")
    if not reason:
        return jsonify({"ok": False, "error": "reason is required"}), 400
    if not raw_text and not files and "blocks" not in body:
        return jsonify({"ok": False, "error": "give at least one of rawText or files"}), 400
    if files is not None and not isinstance(files, list):
        return jsonify({"ok": False, "error": "files must be a list"}), 400
    if "acceptanceCriteria" in body:
        from acceptance_override import _check_lines as _check_criteria_lines
        criteria_err = _check_criteria_lines(body.get("acceptanceCriteria"))
        if criteria_err:
            return jsonify({"ok": False, "error": criteria_err}), 400
    blocks_ids = None
    if "blocks" in body:
        blocks_ids, blocks_err = _check_blocks(body.get("blocks"))
        if blocks_err:
            return jsonify({"ok": False, "error": blocks_err}), 400

    from routes.task import api_task_requeue, _qdir_for_request, _clean_slate_for_fresh_adhoc_attempt
    qdir, scope = _qdir_for_request(body)
    if qdir is None:
        qdir = _pipeline_queue_dir()
    if qdir is None:
        return jsonify({"ok": False, "error": "AGENT_MANAGER_PIPELINE_DIR is not set"}), 500
    qdir = Path(qdir)
    record_file = qdir / state / f"{task_id}.json"
    if not record_file.exists():
        return jsonify({"ok": False, "error": f"no task '{task_id}' in {state}"}), 404
    original = record_file.read_bytes()
    record = json.loads(original.decode("utf-8"))
    old_files = _listed_files((record.get("promptContext") or {}).get("rawText"))
    # A stored acceptance list is kept by a text-only amend and replaced by one that carries acceptanceCriteria.
    stored_list = (record.get("promptContext") or {}).get("acceptanceCriteria")
    had_stored_list = isinstance(stored_list, list) and len(stored_list) > 0
    acceptance_note = None
    if had_stored_list:
        if "acceptanceCriteria" in body:
            acceptance_note = "acceptance list replaced"
        elif raw_text:
            acceptance_note = "acceptance list kept"
    kept_fields = {}
    if acceptance_note == "acceptance list kept":
        kept_fields = {
            "acceptanceKept": stored_list,
            "acceptanceKeptNote": "This acceptance list was kept as it was; it still decides what review and planning check. Send acceptanceCriteria to replace it.",
        }
    if state in UNCLAIMED_STATES and record.get("claimedBy"):
        return jsonify({"ok": False, "error": f"task '{task_id}' is claimed by {record['claimedBy']}; amend only applies to unclaimed tasks"}), 400
    # A node holding the task is drafting it: an amend written now would be overwritten when that draft comes back.
    # Refused before any write. An unreadable lease ledger is refused too, not read as empty (P-4).
    holder, ledger_problem = _node_holding(record, task_id)
    if ledger_problem:
        return jsonify({"ok": False, "error": f"the node lease ledger at {_nodes_dir() / 'leases.json'} cannot be read, so the amend is refused; send the change again once it can be read."}), 409
    if holder:
        return jsonify({"ok": False, "error": f"task {task_id} is leased to node {holder}; the node is drafting it and an amend now would be lost when the draft comes back. Wait for the draft to come back, then send the change again."}), 409
    # In blocked and needs-clarification the requeue view below applies the new list, once.
    if state in UNCLAIMED_STATES and "acceptanceCriteria" in body:
        from acceptance_override import apply_acceptance_override
        status, msg = apply_acceptance_override(
            record, body.get("acceptanceCriteria"),
            by=str(body.get("operator") or body.get("operatorId") or "operator").strip(),
            why=reason,
            append_history=lambda t, stage, detail: t.setdefault("history", []).append(
                {"stage": stage, "at": datetime.now(timezone.utc).isoformat(), "detail": detail}),
        )
        if status != 200:
            return jsonify({"ok": False, "error": msg}), status
    # A new rawText replaces the draft basis, so the stale plan fields from the old text are stripped too, with the same
    # list the blocked path uses (one list, one helper). A text-free amend leaves them alone.
    if raw_text and state in UNCLAIMED_STATES:
        _clean_slate_for_fresh_adhoc_attempt(record)
    _apply_amendment(record, str(raw_text).strip() if raw_text else None, files, reason, state, acceptance=acceptance_note)
    if state == "blocked":
        settled = _settle_partial_work_for_amend(record, files)
        if settled is not None:
            action, detail = settled
            record.setdefault("history", []).append({"stage": "partial-work", "at": datetime.now(timezone.utc).isoformat(), "detail": detail})
            if action == "drop":
                from routes.task import _PARTIAL_WORK_FIELDS
                for field in _PARTIAL_WORK_FIELDS:
                    record.pop(field, None)
    if blocks_ids is not None:
        old_blocks = record.get("blocks") or []
        record["blocks"] = blocks_ids
        record.setdefault("history", []).append({"stage": "blocks-amended", "at": datetime.now(timezone.utc).isoformat(), "detail": f"blocks: {', '.join(old_blocks) or 'none'} -> {', '.join(blocks_ids)} ({reason})"})
    tmp = record_file.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, record_file)
    new_files = _listed_files((record.get("promptContext") or {}).get("rawText"))

    # The amend write is done. If the file is no longer in the folder it was written to, a promotion moved it
    # after the write: the amendment may not be in the record, so say where the task is now instead of 200.
    if state in UNCLAIMED_STATES and not record_file.exists():
        now_in = _find_task_folder(qdir, task_id)
        return jsonify({
            "ok": False,
            "id": task_id,
            "error": f"task moved out of {state}/ after the amend write; the amendment may not be in the record",
            "now_in": now_in,
        }), 409

    # An unclaimed pending/adhoc task is already where a requeue would put it (the requeue view refuses it with 409
    # "already has a task in <state>/" after the text was written, so a caller read the 409 as a failed amend, friction 2503).
    if state in UNCLAIMED_STATES:
        payload = {"ok": True, "id": task_id, "amended": True, "state": state}
        payload.update(kept_fields)
        dependents = _repoint_after_amend(qdir, task_id, old_files, new_files)
        if dependents is not None:
            payload["dependents"] = dependents
        return jsonify(payload), 200

    # Delegate the requeue to the existing view (same request context; it honors ?project= like this route).
    # A requeue that is refused must leave the record as it was: put the original bytes back, then answer with the refusal.
    amended = record_file.read_bytes()
    try:
        response = make_response(api_task_requeue(state, task_id))
    except HTTPException:
        _restore_record(record_file, amended, original)
        raise
    if response.status_code >= 400:
        _restore_record(record_file, amended, original)
    elif kept_fields:
        data = response.get_json(silent=True)
        if isinstance(data, dict):
            data.update(kept_fields)
            response = make_response(jsonify(data), response.status_code)
    if response.status_code < 400:
        dependents = _repoint_after_amend(qdir, task_id, old_files, new_files)
        if dependents is not None:
            data = response.get_json(silent=True)
            if isinstance(data, dict):
                data["dependents"] = dependents
                response = make_response(jsonify(data), response.status_code)
    return response


@task_amend_bp.route("/api/hub/<hub_id>/insert-piece", methods=["POST"])
def api_hub_insert_piece(hub_id):
    body = request.get_json(silent=True) or {}
    before = body.get("before")
    after = body.get("after")
    if bool(before) == bool(after):
        return jsonify({"ok": False, "error": "give exactly one of before or after"}), 400
    title = str(body.get("title") or "").strip()
    raw_text = str(body.get("rawText") or "").strip()
    if not title or not raw_text:
        return jsonify({"ok": False, "error": "title and rawText are required"}), 400

    # Resolve the project the request names (or the active one if none) so the piece lands
    # in the right project's queue / hub subTasks. An unregistered project is a 409 with a
    # reason, returned before any subprocess is spawned.
    from routes.task import _hub_project_for_request
    pipeline_dir, repo_root, error_response = _hub_project_for_request(body)
    if error_response is not None:
        return error_response

    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8") as fh:
        json.dump({"rawText": raw_text}, fh)
        pc_file = fh.name
    args = ["node", str(HUB_ADD_PIECE), hub_id, "--title", title, "--prompt-context-file", pc_file,
            "--who", "dashboard"]
    args += ["--before", str(before)] if before else ["--after", str(after)]
    if pipeline_dir:
        args += ["--pipeline-dir", pipeline_dir]
    env = os.environ.copy()
    if repo_root:
        env["AGENT_MANAGER_REPO_ROOT"] = repo_root
    try:
        proc = subprocess.run(args, capture_output=True, text=True, timeout=60, env=env)
    finally:
        try:
            os.unlink(pc_file)
        except OSError:
            pass
    try:
        result = json.loads(proc.stdout.strip().splitlines()[-1])
    except (ValueError, IndexError):
        return jsonify({"ok": False, "error": (proc.stderr or proc.stdout or "no output").strip()}), 409
    if result.get("ok"):
        return jsonify(result), 200
    err = str(result.get("error") or "")
    status = 404 if "no coordinating hub" in err else 409
    return jsonify(result), status
