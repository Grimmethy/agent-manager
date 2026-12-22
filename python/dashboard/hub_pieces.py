from __future__ import annotations

from typing import Callable


def _piece_for_branch(hub: dict, branch: str) -> dict | None:
    """The hub's piece (its `subTasks` entry) whose branch is `branch`, or None.

    `hub["pieceBranches"]` maps piece_id -> branch name. A single-branch hub has no
    pieceBranches entry for the branch, so this returns None and the caller keeps the
    whole-hub readiness gate.

    This is a pure function of the hub dict -- no dashboard package imports, so it
    can be used in read paths that must not pull in flask (which `pipeline_1_more.py`
    does at the top level). The same logic lives in `routes/pipeline_1_more.py` as
    `_piece_for_branch` there; this module is the import-cycle-safe copy used by
    `hub_pieces.py` and any read-only caller.
    """
    piece_branches = hub.get("pieceBranches") or {}
    if not isinstance(piece_branches, dict):
        return None
    piece_id = next((pid for pid, b in piece_branches.items() if b == branch), None)
    if piece_id is None:
        return None
    for st in hub.get("subTasks") or []:
        if str(st.get("id") or st.get("pieceId") or "") == str(piece_id):
            return st
    return None


def hub_all_pieces_merged(hub: dict, piece_for_branch: Callable[[str], dict | None]) -> bool:
    '''True iff hub['pieceBranches'] is non-empty and every branch maps to a merged piece.

    pieceBranches maps piece_id -> branch name, so each branch value is looked up with
    piece_for_branch(branch). A branch is merged when the returned piece record has mergedAt
    set. A None lookup result means the branch has no piece, so the hub is not all merged.

    Base membership (a branch already contained in the base) is not expressible with this
    signature; it is expected to be reflected by the lookup itself. Open question for the
    coordinator: whether the lookup should report base-contained branches as merged.

    This module uses only the standard library and imports nothing from the dashboard
    package, so there is no import cycle: the lookup is passed in as a callable.
    '''
    piece_branches = hub.get('pieceBranches') or {}
    if not isinstance(piece_branches, dict) or not piece_branches:
        return False
    for branch in piece_branches.values():
        piece = piece_for_branch(branch)
        if not isinstance(piece, dict) or not piece.get('mergedAt'):
            return False
    return True
