"""Pure planning helper for a manual requeue of a blocked task.

No file I/O here: the caller reads the task record, applies the returned fields, appends the
history entries (stamping their 'at' timestamp), and reports the result.

Continuation field names match src/reject-retry-check.js (READMIT_CLEAN_SLATE_FIELDS).
"""

CONTINUATION_FIELDS = (
    "priorPartialDiff",
    "agenticContinuationNote",
    "agenticContinuationCount",
    "isAgenticContinuation",
    "priorRejectionFeedback",
)

# Captured fields written onto done/ records by the branch-pin step before the remote delete.
REQUEUE_CAPTURED_FIELDS = ("headCommit", "keepRef")


def plan_blocked_requeue(source, feedback, fresh):
    """Decide what a manual requeue of a blocked task keeps.

    Returns a dict with keys:
      fields      -- dict to write onto the pending record (continuation fields, or {})
      history     -- list of history entries to append to data["history"]
      partialKept -- True only when a partial diff is carried into the new pending record
      resumes     -- non-empty sentence describing where the redraft starts
    """
    source = source if isinstance(source, dict) else {}
    feedback = feedback.strip() if isinstance(feedback, str) else ""
    fresh = fresh is True

    diff = source.get("priorPartialDiff")
    has_diff = isinstance(diff, str) and diff.strip() != ""
    is_continuation = source.get("isAgenticContinuation") is True
    note = source.get("agenticContinuationNote")
    note = note if isinstance(note, str) else ""

    keep_ref = source.get("keepRef")
    is_requeue_origin = isinstance(keep_ref, str) and keep_ref.strip() != ""
    head_commit = source.get("headCommit")

    if not fresh and has_diff and (is_continuation or is_requeue_origin):
        carried_note = note
        if feedback:
            carried_note = (note + "\n" if note else "") + "Operator feedback: " + feedback
        prior = source.get("priorRejectionFeedback")
        prior = list(prior) if isinstance(prior, list) else []
        if feedback:
            prior.append(feedback)
        count = source.get("agenticContinuationCount")
        count = count if isinstance(count, int) and not isinstance(count, bool) else 0
        fields = {
            "priorPartialDiff": diff,
            "agenticContinuationNote": carried_note,
            "agenticContinuationCount": count,
            "isAgenticContinuation": is_continuation,
            "priorRejectionFeedback": prior,
        }
        if is_requeue_origin:
            fields["keepRef"] = keep_ref
        if isinstance(head_commit, str) and head_commit.strip():
            fields["headCommit"] = head_commit
        return {
            "fields": fields,
            "history": [],
            "partialKept": True,
            "resumes": "Resumes from the carried partial diff; the redraft finishes the remaining work on top of it.",
        }

    history = []
    if fresh and is_continuation and has_diff:
        history.append({
            "stage": "requeue-fresh-discarded-partial",
            "detail": "Manual fresh requeue discarded the carried partial diff; kept here for reference.",
            "priorPartialDiff": diff,
            "agenticContinuationNote": note,
        })
        resumes = "Starts a fresh worktree; the discarded partial diff is kept in the task history."
    else:
        resumes = "Starts from a clean worktree."

    return {
        "fields": {},
        "history": history,
        "partialKept": False,
        "resumes": resumes,
    }
