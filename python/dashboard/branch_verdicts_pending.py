"""Pending verdicts for held hub branches (branches not yet in the listing).

When a user votes on a branch that exists on origin but hasn't been fetched into the
unmerged list yet (listing lags by a minute or two), we store the verdict in a pending
file. When the listing refreshes and the branch appears with a matching head SHA, the
verdict is applied and the pending file removed. If the listed head SHA differs from the
parked head SHA, the pending file is kept (never applied to a different head) and a
`sha_mismatch_kept` event is logged.

This module is standalone (same pattern as branch_verdicts.py): it must not import
from app at top level to avoid circular imports. Everything it needs is passed in.
"""
import json
import logging
import os
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path

from verdict_store import VerdictStoreCorruptError

logger = logging.getLogger(__name__)

PENDING_DIR = "pending_verdicts"


def _pending_path(qdir, branch):
    """Return the path for a branch's pending verdict file.

    Sanitizes the branch name by replacing '/' with '_' to avoid path traversal.
    """
    safe_name = branch.replace("/", "_")
    return Path(qdir) / PENDING_DIR / f"{safe_name}.json"


def store_pending_verdict(qdir, branch, head_sha, verdict, reasons, source, replaces_time=None, supersede_reason=None, _scan_status=None, _project=None):
    """Atomically write a pending verdict for a branch.

    Creates {qdir}/pending_verdicts/{branch}.json with the verdict data.
    Uses atomic write (temp file + os.replace) to avoid corruption.
    """
    pending_path = _pending_path(qdir, branch)
    pending_path.parent.mkdir(parents=True, exist_ok=True)
    data = {
        "branch": branch,
        "headSha": head_sha,
        "verdict": verdict,
        "reasons": list(reasons),
        "source": source,
        "parkedAt": _now_iso(),
        "waitingFor": _waiting_for(_project, _scan_status),
    }
    # Kept only when sent: a merge that replaces a standing needs-work or hold must still name it when it is applied.
    data.update({k: v for k, v in (("replaces_time", replaces_time), ("supersede_reason", supersede_reason)) if v is not None})
    fd, tmp = tempfile.mkstemp(dir=str(pending_path.parent), prefix="pending.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, indent=2)
        os.replace(tmp, pending_path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


_WAITING_KEYS = ("project", "scanState", "scanSince", "done", "total")


def _now_iso():
    """Current UTC time as an ISO 8601 string."""
    return datetime.now(timezone.utc).isoformat()


def _waiting_for(project, scan_status):
    """Snapshot what a parked verdict waits for, from branch_projects.scan_status().

    Uses only the scan entry whose label is `project` (the branch's project). scan_status() has no
    done/total progress, so those are always None. Anything missing stays None; nothing is invented.
    """
    out = dict.fromkeys(_WAITING_KEYS)
    if project is None or not isinstance(scan_status, dict):
        return out
    for entry in scan_status.get("pending") or []:
        if isinstance(entry, dict) and entry.get("label") == project:
            out.update(project=project, scanState=entry.get("state"), scanSince=entry.get("startedAt"))
            return out
    for entry in scan_status.get("errors") or []:
        if isinstance(entry, dict) and entry.get("label") == project:
            out.update(project=project, scanState="error")
            return out
    return out


def _with_defaults(data):
    """Records written before parkedAt/waitingFor existed load with both set to None."""
    data.setdefault("parkedAt", None)
    data.setdefault("waitingFor", None)
    return data


def get_pending_verdict(qdir, branch):
    """Read and parse a pending verdict file, or None if not found."""
    pending_path = _pending_path(qdir, branch)
    if not pending_path.exists():
        return None
    try:
        data = json.loads(pending_path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            return None
        return _with_defaults(data)
    except (OSError, ValueError):
        return None


def parked_for_supersede(qdir, branch):
    """The parked record the supersede check reads. None when nothing is parked. A parked file that exists but cannot be read raises, so the caller refuses and nothing is written over it."""
    pending_path = _pending_path(qdir, branch)
    if not pending_path.exists():
        return None
    try:
        data = json.loads(pending_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise VerdictStoreCorruptError(f"the parked verdict for '{branch}' cannot be read ({exc}); it was not overwritten") from exc
    if not isinstance(data, dict):
        raise VerdictStoreCorruptError(f"the parked verdict for '{branch}' is not a JSON object; it was not overwritten")
    return _with_defaults(data)


def remove_pending_verdict(qdir, branch):
    """Delete a pending verdict file if it exists."""
    pending_path = _pending_path(qdir, branch)
    if pending_path.exists():
        try:
            pending_path.unlink()
            return True
        except OSError:
            return False
    return False


def _update_pending(qdir, branch, fields):
    """Merge `fields` into a parked record and rewrite it atomically. Best-effort: a failed write leaves the record as it was."""
    data = get_pending_verdict(qdir, branch)
    if data is None:
        return False
    data.update(fields)
    pending_path = _pending_path(qdir, branch)
    try:
        fd, tmp = tempfile.mkstemp(dir=str(pending_path.parent), prefix="pending.", suffix=".tmp")
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, indent=2)
        os.replace(tmp, pending_path)
        return True
    except OSError:
        return False


def list_pending_verdicts(qdir):
    """List all pending verdicts as a list of dicts."""
    pending_dir = Path(qdir) / PENDING_DIR
    if not pending_dir.is_dir():
        return []
    result = []
    for json_file in sorted(pending_dir.glob("*.json")):
        try:
            data = json.loads(json_file.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                result.append(_with_defaults(data))
        except (OSError, ValueError):
            continue
    return result


def apply_pending_verdicts(qdir, repo_root, list_unmerged_branches, _run_git, bv):
    """Apply pending verdicts for branches that are now in the listing.

    For each pending verdict:
    - Check if the branch is in the current listing; if it is missing, do one forced
      refresh of the listing (at most once per call) and check again
    - If the branch is still not listed, keep the pending file
    - If the listed headSha is missing, keep the pending file (outcome kept_no_listed_sha)
    - If the listed headSha differs from the parked headSha, keep the pending file and
      log sha_mismatch_kept; the verdict is not applied
    - If a person's later needs-work or hold refuses the parked merge, the pending file is
      removed and refused_by_standing_verdict is logged: the later verdict stands
    - If the SHAs match, apply the verdict; the pending file is removed only after
      record_verdict succeeds. If it raises, the file is kept (record_failed_kept)
    """
    pending_list = list_pending_verdicts(qdir)
    if not pending_list:
        return

    branches = list_unmerged_branches(force=False) or []
    refreshed = False

    for pending in pending_list:
        branch = pending.get("branch")
        parked_sha = pending.get("headSha")
        if not branch or not parked_sha:
            # Malformed pending file: nothing can be applied from it
            if branch:
                remove_pending_verdict(qdir, branch)
            continue

        match = next((b for b in branches if b.get("branch") == branch), None)
        if match is None and not refreshed:
            refreshed = True
            branches = list_unmerged_branches(force=True) or []
            match = next((b for b in branches if b.get("branch") == branch), None)
        if match is None:
            # Branch still not listed, keep pending
            continue

        listed_sha = match.get("headSha")
        if not listed_sha:
            logger.info(
                f"Pending verdict for {branch} kept: parked_sha={parked_sha} "
                f"listed_sha=None outcome=kept_no_listed_sha"
            )
            continue

        if listed_sha != parked_sha:
            logger.info(
                f"Pending verdict for {branch} kept: parked_sha={parked_sha} "
                f"listed_sha={listed_sha} outcome=sha_mismatch_kept"
            )
            continue

        if pending.get("attachedAt"):
            # Already recorded on an earlier pass: only the removal is retried, so it is never recorded twice.
            if remove_pending_verdict(qdir, branch):
                logger.info(f"Applied pending verdict for {branch}: parked_sha={parked_sha} outcome=applied_removal_retried")
            continue
        try:
            bv.record_verdict(
                qdir, branch, listed_sha,
                pending["verdict"], pending["reasons"], pending["source"],
                **{k: pending[k] for k in ("replaces_time", "supersede_reason") if pending.get(k) is not None}
            )
        except Exception as exc:
            if getattr(exc, "code", None) == "verdict_supersede_refused":
                # A needs-work or hold came after the merge was parked: the later verdict stands, and trying again can never succeed.
                remove_pending_verdict(qdir, branch)
                logger.warning(
                    f"Pending verdict for {branch} dropped: parked_sha={parked_sha} "
                    f"outcome=refused_by_standing_verdict: {exc}"
                )
                continue
            logger.warning(
                f"Pending verdict for {branch} kept: parked_sha={parked_sha} "
                f"listed_sha={listed_sha} outcome=record_failed_kept: {exc}"
            )
            _update_pending(qdir, branch, {"drainError": f"{type(exc).__name__}: {exc}"})
            continue

        if not remove_pending_verdict(qdir, branch):
            # Recorded, but the parked file would not go: mark it so no later pass records it again.
            _update_pending(qdir, branch, {"attachedAt": time.time()})
            logger.warning(f"Pending verdict for {branch} recorded but parked file not removed: removal retried next listing")
            continue
        logger.info(
            f"Applied pending verdict for {branch}: parked_sha={parked_sha} "
            f"listed_sha={listed_sha} outcome=applied"
        )
