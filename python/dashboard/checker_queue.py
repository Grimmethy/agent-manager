"""Reader for checker-queue.json written by agent-manager-pipeline-ops.

The file lives in the pipeline-ops state folder (the same folder that holds
checker-ledger.jsonl).  Its shape is::

    {"at": "<ISO time>", "branches": {"<repo>|<branch>": {"ahead": N}, ...}}

A missing file, an unreadable file, bad JSON, or a non-integer ``ahead``
returns an empty mapping.  Failures are logged through the drain's own logger
so the operator sees them in the drain log (P-4).

One instance.  agent-manager-pipeline-ops owns writes; this module only reads.
"""

import json
import logging
import os
from pathlib import Path

from routes.context_worker import state_dir as _context_state_dir

logger = logging.getLogger("drain")

_QUEUE_FILE = "checker-queue.json"
_REPO_KEY = "agent-manager-pipeline-ops"


def _ops_state_dir(env=None):
    """Pipeline-ops state folder: env override, else the registered project."""
    env = os.environ if env is None else env
    override = (env.get("AGENT_MANAGER_PIPELINE_OPS_DIR") or "").strip()
    if override:
        return Path(override)
    try:
        from app import read_project_registry
    except Exception:  # noqa: BLE001 -- best-effort, never raise
        return None
    for entry in read_project_registry():
        root = str(entry.get("repoRoot") or "")
        if root and os.path.basename(os.path.realpath(root)) == _REPO_KEY:
            return Path(root)
    return None


def read_checker_queue(env=None):
    """Return ``{"<repo>|<branch>": {"ahead": N}, ...}`` from checker-queue.json.

    One file read per call.  A missing file, unreadable file, bad JSON, or any
    non-integer ``ahead`` value yields ``{}`` (no line shown on the card).
    Failures are logged through the drain's own logger.
    """
    state_dir = _ops_state_dir(env)
    if state_dir is None:
        return {}
    path = state_dir / _QUEUE_FILE
    try:
        with path.open("r", encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError) as exc:
        logger.warning("checker-queue.json unreadable at %s: %s: %s", path, type(exc).__name__, exc)
        return {}
    if not isinstance(data, dict):
        logger.warning("checker-queue.json top-level is not an object, ignoring")
        return {}
    branches = data.get("branches")
    if not isinstance(branches, dict):
        return {}
    out = {}
    for key, value in branches.items():
        if not isinstance(value, dict):
            continue
        ahead = value.get("ahead")
        if not isinstance(ahead, int) or isinstance(ahead, bool):
            continue
        out[key] = {"ahead": ahead}
    return out


def attach_checker_ahead(branches, queue=None, env=None):
    """Add ``checkerAhead`` (int) to each branch whose repo|branch is in ``queue``.

    ``queue`` defaults to a fresh read of checker-queue.json.  The match uses
    ``<repo-basename>|<branch>`` where ``repo-basename`` is the card's own
    project (the basename of its repo root).  Branches without a match keep no
    ``checkerAhead`` key.  A branch whose project has no repo root is skipped.
    """
    if queue is None:
        queue = read_checker_queue(env=env)
    if not queue:
        return branches
    out = []
    for b in branches:
        repo_root = b.get("project") and b["project"].get("repoRoot")
        if not repo_root:
            out.append(b)
            continue
        repo_name = os.path.basename(os.path.realpath(str(repo_root)))
        branch = b.get("branch") or ""
        key = f"{repo_name}|{branch}"
        entry = queue.get(key)
        if entry and isinstance(entry.get("ahead"), int) and not isinstance(entry.get("ahead"), bool):
            out.append({**b, "checkerAhead": entry["ahead"]})
        else:
            out.append(b)
    return out
