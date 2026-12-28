"""Why a blocked task is not tried again: the overseer's `repeat-block-hold` row (agent-manager-pipeline-ops src/overseer-nc-sort.js).

The overseer holds a task that was blocked again for the same reason with nothing changed, and writes one row to its ledger. Read only; never raises.
"""
import json

from routes.owner_holds import overseer_ledger_path

ACTION = "repeat-block-hold"
STATES = ("blocked", "needs-clarification")   # a task that ran out of retries waits in needs-clarification, and most holds are written there


def _last_block_at(record):
    return max((str(h.get("at") or "") for h in record.get("history") or [] if isinstance(h, dict) and h.get("stage") == "blocked"), default="")


def repeat_hold_for(task_id, record, env=None):
    """{count, reason} for the newest hold written after the record's last block, else None. A row that cannot be read is skipped."""
    if not task_id or not isinstance(record, dict) or not record.get("blockedReason"):
        return None
    since = _last_block_at(record)
    found = None
    try:
        with open(overseer_ledger_path(env), errors="replace") as fh:
            for line in fh:
                if ACTION not in line or task_id not in line:
                    continue
                try:
                    row = json.loads(line)
                    repeat = row["repeat"]
                    if row["action"] == ACTION and row["key"] == task_id and str(row["at"]) >= since:
                        found = {"count": int(repeat["count"]), "reason": str(repeat.get("reason") or "")}
                except (ValueError, KeyError, TypeError, AttributeError):
                    continue
    except OSError:
        return None
    return found
