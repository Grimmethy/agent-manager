"""Apply-gate authority: decides whether a task may be applied.

The decision reads ONLY the structured `majorityVote` field, written by the majority-vote
step. History text (including an `approved` event or its `detail`) is never approval.
"""

HOLD_REASON_NO_STRUCTURED_VOTE = "no-structured-majority-vote"


def apply_decision(record):
    """Return (allow: bool, reason: str) for a task record dict.

    - majorityVote missing, not a dict, or with a non-bool `approved` -> hold.
    - majorityVote.approved is True -> allow.
    - majorityVote.approved is False -> hold.
    """
    mv = record.get("majorityVote") if isinstance(record, dict) else None
    if not isinstance(mv, dict) or not isinstance(mv.get("approved"), bool):
        return False, HOLD_REASON_NO_STRUCTURED_VOTE
    if mv["approved"]:
        return True, "majority-vote-approved"
    return False, "majority-vote-rejected"


def apply_gate_held_event(task_id, reason):
    """Build the `apply-gate-held` history event for a held task. The caller appends it."""
    return {"stage": "apply-gate-held", "reason": reason, "taskId": task_id}
