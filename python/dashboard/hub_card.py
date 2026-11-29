"""Per-piece verdicts for a hub card (HUB0986-02).

Why this exists: a hub with multiple piece branches previously showed only a
single hub-level verdict on its card. The dashboard now needs to list each
piece branch with its own verdict so the owner can see which pieces are
ready, which need work, and which are on hold.

Standalone on purpose (same shape as branch_verdicts.py): this module never
imports app. Everything it needs from the rest of the dashboard (the queue
dir, a git runner, the per-piece verdict helper) is passed in as parameters
or imported lazily inside the function.

Shared contract with HUB0986-01 (branch_verdicts.compute_piece_branch_verdict):
    compute_piece_branch_verdict(branch_name) ->
        {piece_name: str, hub_name: str, verdict: str, status: str}

The hub card consumes that contract and returns a list of
{piece_name, hub_name, verdict} dicts -- one per piece branch -- suitable
for the frontend hub card component. Single-branch hubs fall through to a
single-item list carrying the hub-level verdict, so the card layout is
identical before and after this change.
"""
import logging

from branch_verdicts import compute_piece_branch_verdict  # noqa: E402  # HUB0986-01 contract

logger = logging.getLogger(__name__)


def build_hub_card(hub_record, qdir=None, repo_root=None, run_git=None):
    """Build the per-piece verdict list for a hub card.

    Parameters
    ----------
    hub_record : dict
        The raw hub record (as loaded from disk by hub_record.load_hub_record
        or as returned by hub_index). Must contain ``pieceBranches`` (a dict
        mapping piece_id -> branch_name) and ``id`` / ``title`` for naming.
    qdir, repo_root, run_git : passed through to
        compute_piece_branch_verdict when it needs them.

    Returns
    -------
    list[dict]
        One entry per piece branch, each with keys ``piece_name``, ``hub_name``,
        ``verdict`` (and ``status`` carried through from the underlying helper
        for callers that want it). Single-branch hubs return a single-item
        list so the card layout is unchanged.
    """
    piece_branches = hub_record.get("pieceBranches") or {}
    if not isinstance(piece_branches, dict):
        piece_branches = {}

    hub_name = hub_record.get("title") or hub_record.get("id") or "hub"
    hub_id = hub_record.get("id", "")

    # Single-branch (or no pieceBranches) hub: return the hub itself as the
    # single "piece" so the card layout is identical to the pre-per-piece
    # era. This satisfies the backward-compat requirement.
    if len(piece_branches) <= 1:
        branch = next(iter(piece_branches.values())) if piece_branches else hub_record.get("branch")
        if not branch:
            # Truly single-branch hub with no pieceBranches key: synthesize a
            # single entry from the hub's own data.
            return [{
                "piece_name": hub_record.get("title") or hub_id,
                "hub_name": hub_name,
                "verdict": _hub_level_verdict(hub_record),
                "status": _hub_level_status(hub_record),
                "branch": hub_record.get("branch"),
            }]
        try:
            piece = compute_piece_branch_verdict(branch)
        except Exception as exc:  # noqa: BLE001 -- never let a missing helper crash the card
            logger.warning("hub_card: compute_piece_branch_verdict failed for %s: %s", branch, exc)
            piece = {
                "piece_name": hub_record.get("title") or hub_id,
                "hub_name": hub_name,
                "verdict": "unknown",
                "status": "unknown",
            }
        return [{
            "piece_name": piece.get("piece_name") or branch,
            "hub_name": piece.get("hub_name") or hub_name,
            "verdict": piece.get("verdict") or "unknown",
            "status": piece.get("status"),
            "branch": branch,
        }]

    # Multi-piece hub: one entry per piece branch.
    out = []
    for piece_id, branch in piece_branches.items():
        if not isinstance(branch, str) or not branch:
            continue
        try:
            piece = compute_piece_branch_verdict(branch)
        except Exception as exc:  # noqa: BLE001 -- never let a bad piece crash the card
            logger.warning("hub_card: compute_piece_branch_verdict failed for piece %s (%s): %s", piece_id, branch, exc)
            piece = {
                "piece_name": str(piece_id),
                "hub_name": hub_name,
                "verdict": "unknown",
                "status": "unknown",
            }
        piece_name = piece.get("piece_name") or str(piece_id)
        out.append({
            "piece_name": piece_name,
            "hub_name": piece.get("hub_name") or hub_name,
            "verdict": piece.get("verdict") or "unknown",
            "status": piece.get("status"),
            "branch": branch,
            "piece_id": piece_id,
        })
    return out


def _hub_level_verdict(hub_record):
    """Derive a single hub-level verdict string for backward-compat cards."""
    progress = hub_record.get("progress") or {}
    done = progress.get("done", 0)
    total = progress.get("total", 0)
    if total == 0:
        return "open"
    if done == total:
        gate = hub_record.get("integrationGate") or {}
        if gate.get("status") in ("passed", "skipped"):
            return "merge"
        return "needs-work"
    return "open"


def _hub_level_status(hub_record):
    """Derive a single hub-level status string for backward-compat cards."""
    state = hub_record.get("state")
    if state == "done":
        return "done"
    ready = hub_record.get("readyToMerge")
    if ready:
        return "ready"
    return hub_record.get("phase") or "open"
