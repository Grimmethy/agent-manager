"""Replace promptContext.acceptanceCriteria for a person's correction (answer or blocked requeue).

When an operator sends acceptanceCriteria through the answer or blocked-requeue route,
this helper validates the list, replaces promptContext.acceptanceCriteria, keeps the old
list on the TOP-LEVEL field acceptanceCriteriaReplaced (never inside promptContext, which
the grounding and plan prompts print), and appends one history line. Validation runs
first; nothing is written on a 400.
"""
import json
from datetime import datetime, timezone
from pathlib import Path

# The form limits are shared with src/manager-action.js and src/question-handler.js: read them from the repo's rules file.
RULES_PATH = Path(__file__).resolve().parents[2] / "src" / "acceptance-form-rules.json"
with RULES_PATH.open(encoding="utf-8") as _rules_file:
    _RULES = json.load(_rules_file)
MAX_LINES = _RULES["maxLines"]
MAX_LINE_CHARS = _RULES["maxLineChars"]
SET_ASIDE_FIELDS = (
    "lastGoodPlan",
    "planResponse",
    "draftAttempts",
    "orientNotes",
    "acceptanceCriteria",
    "acceptanceCriteriaSource",
    "priorRejectionFeedback",
)


def _check_lines(lines):
    """Return None when valid, else a 400 error string."""
    if not isinstance(lines, list):
        return "acceptanceCriteria must be a list of text lines"
    if len(lines) == 0:
        return "acceptanceCriteria must not be empty"
    if len(lines) > MAX_LINES:
        return f"acceptanceCriteria must have at most {MAX_LINES} lines (got {len(lines)})"
    for i, line in enumerate(lines, 1):
        if not isinstance(line, str) or not line.strip():
            return f"acceptanceCriteria line {i} is not text"
        if len(line.strip()) > MAX_LINE_CHARS:
            return f"acceptanceCriteria line {i} is over {MAX_LINE_CHARS} characters"
    return None


def _as_list(value):
    """Old list as a list. A single string is kept whole as one entry, never split into characters."""
    if value is None:
        return []
    if isinstance(value, str):
        return [value]
    if isinstance(value, list):
        return list(value)
    return [value]


def apply_acceptance_override(task, lines, *, by, why, append_history):
    """Apply an operator-supplied acceptance-criteria override.

    Returns (status, message). Writes nothing unless validation passes.
    On success: status=200, message=None.
    On failure: status=400, message is the validation reason.
    """
    reason = why.strip() if isinstance(why, str) else ""
    if not reason:
        return 400, "acceptanceReason is required when acceptanceCriteria is sent"
    err = _check_lines(lines)
    if err:
        return 400, err
    new_lines = [line.strip() for line in lines]

    pc = task.get("promptContext")
    if not isinstance(pc, dict):
        pc = {}
        task["promptContext"] = pc
    previous = _as_list(pc.get("acceptanceCriteria"))
    record = {
        "at": datetime.now(timezone.utc).isoformat(),
        "by": by,
        "why": reason,
        "previous": previous,
    }
    task_list = task.get("acceptanceCriteria")
    if isinstance(task_list, list) and task_list:
        record["taskAcceptanceCriteria"] = list(task_list)
    replaced = task.get("acceptanceCriteriaReplaced")
    if not isinstance(replaced, list):
        replaced = []
    set_aside = task.get("setAside") if isinstance(task.get("setAside"), dict) else {}
    for field in SET_ASIDE_FIELDS:
        if field in task:
            set_aside[field] = task.pop(field)
    if set_aside:
        task["setAside"] = set_aside
    replaced.append(record)
    task["acceptanceCriteriaReplaced"] = replaced
    pc["acceptanceCriteria"] = new_lines
    append_history(task, "acceptance-replaced", f"acceptance criteria replaced by {by}: {reason}")
    return 200, None
