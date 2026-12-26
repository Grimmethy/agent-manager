"""Pure helpers over dashboard branch dicts for hubs whose pieces live on separate branches.

Each branch dict has a ``branch`` key (name), an optional ``hub`` dict (with ``id``), and the
``hubSiblingConflicts`` list populated by ``_annotate_hub_sibling_conflicts`` in ``app_branch_helpers.py``.

No timers, no polling. Every function is pure (no I/O, no side effects).
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from branch_verdicts import VERDICTS  # noqa: E402


def group_piece_branches(branches):
    """Group piece branch names by their coordinator hub id.

    Returns ``{hub_id: [branch_names]}`` in insertion order. Branches without a ``hub`` field are
    skipped (they are not pieces of any hub).
    """
    grouped = {}
    for b in branches:
        hub = b.get("hub")
        if not hub or not hub.get("id"):
            continue
        hub_id = hub["id"]
        grouped.setdefault(hub_id, []).append(b["branch"])
    return grouped


def aggregate_hub_verdict(per_branch_verdicts):
    """Aggregate per-piece verdicts into a single hub verdict.

    Returns ``"pass"`` only when *every* piece's own verdict equals the passing verdict
    (``"merge"``, read from :data:`branch_verdicts.VERDICTS`). Returns ``"pending"`` when any
    piece is missing a verdict (overrides ``"fail"``). Otherwise returns ``"fail"``.
    """
    passing = VERDICTS[0]  # "merge"
    has_pending = False
    has_fail = False
    for v in per_branch_verdicts:
        if v is None:
            has_pending = True
        elif v != passing:
            has_fail = True
    if has_pending:
        return "pending"
    if has_fail:
        return "fail"
    return "pass"


def piece_ready_to_merge(branch_dict, own_verdict_passes):
    """Is this single piece ready to merge on its own?

    True only when the piece's own verdict passes **and** it has no sibling conflicts.
    """
    return bool(own_verdict_passes) and not branch_dict.get("hubSiblingConflicts", [])
