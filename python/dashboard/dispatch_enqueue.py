"""FF-11: the dashboard's side of "every claimable task gets a dispatch entry when it becomes claimable".

The routes that make a task claimable call these right after the task file is written: a requeue (api_task_requeue), a needs-clarification answer
(api_task_answer_clarification, api_task_resolve_clarification) and a merge (pipeline_1_more._record_merge_in_task_file, which releases the tasks whose
dependsOn named the merged task). Each one starts `node scripts/dispatch-enqueue.js` and does NOT wait for it: the route answers at once, the script
adds the entry (or does nothing: already queued, unregistered project, lock busy) and logs to dispatch-queue-history.log. A failure to start node is
logged and never fails the route; the overseer's next pass lists the task anyway.

AGENT_MANAGER_DISPATCH_ENQUEUE=off skips the call (the script honours the same switch).
"""
import logging
import os
import subprocess
from pathlib import Path

logger = logging.getLogger(__name__)

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "dispatch-enqueue.js"


def _switched_off():
    return str(os.environ.get("AGENT_MANAGER_DISPATCH_ENQUEUE", "")).strip().lower() == "off"


def _start(args, popen=None):
    """Starts the script in the background. True when it was started, False when skipped or when starting it failed (logged)."""
    if _switched_off():
        return False
    try:
        (popen or subprocess.Popen)(
            ["node", str(SCRIPT), *args],
            cwd=str(SCRIPT.parents[1]),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        return True
    except Exception as exc:  # noqa: BLE001 -- the route's own work is done; this must never turn it into a 500
        logger.warning("dispatch-enqueue could not start for %s: %s", args[:2], exc)
        return False


def enqueue_task(task_id, pipeline_dir, premium=False, event="requeue", popen=None):
    """One task became claimable in the project whose pipeline dir is `pipeline_dir`."""
    args = [str(task_id), str(pipeline_dir), "--event", str(event)]
    if premium:
        args.append("--premium")
    return _start(args, popen)


def enqueue_dependents(merged_task_id, pipeline_dir, popen=None):
    """`merged_task_id` just merged: every task in that project waiting only on merged dependencies gets its entry."""
    return _start(["--dependents-of", str(merged_task_id), str(pipeline_dir)], popen)
