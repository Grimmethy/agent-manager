"""Merge-gate rows for ONE branch and its hub siblings, built fresh on each call.

merge_gate_rows(branch) returns (rows, fetched_at) for the active project. It does the same fetch, the same
ref listing and the same three post-processing calls as app._build_unmerged_branch_list, but it builds a row
only for the wanted branch and for the pushed agent/ refs that are named by the pieces of its hub. Nothing
calls this module yet; the merge gate is wired to it in a later change.

The helpers are read from the running app module when the function is called, never at import time, so this
module does not import app and app does not import it either.

SAFE FALLBACK: when the hub's pieces cannot be matched to refs with certainty, or a sibling row cannot be
built, the function returns list_unmerged_branches(force=True) and its fetch time, exactly as the merge gate
did before this module existed. A missing or already merged branch returns no row, so the caller refuses as
it does today.
"""

import time
from pathlib import Path

_FOR_EACH_REF_FORMAT = "--format=%(refname:short)%09%(objectname)%09%(committerdate:iso-strict)%09%(subject)"
_FETCH_TIMEOUT_SECONDS = 30


def _fallback_full_list(app):
    rows = app.list_unmerged_branches(force=True)
    with app._branch_cache_lock:
        fetched_at = app._branch_fetch_state["at"]
    return rows, fetched_at


def merge_gate_rows(branch):
    """(rows, fetched_at) for `branch` and its hub siblings in the active project.

    A failed `git fetch origin --prune` raises, as _build_unmerged_branch_list does.
    """
    import app  # lazy: the app module is resolved on each call, not at import time

    repo_root = app.get_active_repo_root()
    if not repo_root:
        return _fallback_full_list(app)
    repo_root = Path(repo_root)
    pipeline_dir = app.get_pipeline_dir()
    qdir = (Path(pipeline_dir) / "queue") if pipeline_dir else None

    # (a) Fetch exactly as the full-list builder does; the fetch time is set only after the fetch returned.
    app._run_git(["fetch", "origin", "--prune"], repo_root, timeout=_FETCH_TIMEOUT_SECONDS)
    with app._branch_cache_lock:
        app._branch_fetch_state["at"] = time.time()
        fetched_at = app._branch_fetch_state["at"]

    # (b) Main branch, base sha, memo and ref listing, as in _build_unmerged_branch_list.
    main_branch = app._detect_main_branch(repo_root)
    raw = app._run_git(["for-each-ref", _FOR_EACH_REF_FORMAT, "refs/remotes/origin/agent/"], repo_root)
    try:
        base_sha = app._run_git(["rev-parse", "--verify", "--quiet", f"origin/{main_branch}"], repo_root).strip()
    except (RuntimeError, OSError) as exc:
        base_sha = ""
    memo = app.branch_git_memo.get

    refs = {}
    for line in raw.splitlines():
        if not line.strip():
            continue
        parts = line.split("\t")
        if len(parts) != 4:
            continue
        full_ref, head_sha, pushed_at, subject = parts
        refs[full_ref] = (head_sha, pushed_at, subject)

    def build(full_ref):
        head_sha, pushed_at, subject = refs[full_ref]
        return app._build_branch_row(repo_root, pipeline_dir, qdir, main_branch, base_sha, memo,
                                     full_ref, head_sha, pushed_at, subject)

    wanted_ref = f"origin/{branch}"
    if wanted_ref not in refs:
        return [], fetched_at  # missing: no row, the caller refuses as today
    row = build(wanted_ref)
    if row is None:
        return [], fetched_at  # already merged or landed by squash: no row

    # (b, cont.) Rows for the wanted branch and its hub siblings only.
    rows = [row]
    hub = row.get("hub")
    if hub is not None:
        pieces = hub.get("pieceBranches")
        if not isinstance(pieces, dict) or not pieces or row["branch"] not in pieces.values():
            return _fallback_full_list(app)
        sibling_branches = [b for b in dict.fromkeys(pieces.values()) if b != row["branch"]]
        for sibling in sibling_branches:
            sibling_ref = f"origin/{sibling}"
            if sibling_ref not in refs:
                return _fallback_full_list(app)
        for sibling in sibling_branches:
            sibling_row = build(f"origin/{sibling}")
            if sibling_row is None:
                return _fallback_full_list(app)
            rows.append(sibling_row)

    # (c) The same three calls, in the same order, as _build_unmerged_branch_list.
    listed, _held = app.partition_held_hub_branches(rows)  # held list deliberately not stored
    rows = listed
    app._annotate_hub_sibling_conflicts(repo_root, rows)
    import branch_verdicts  # lazy, as app.py does
    branch_verdicts.enrich_branches_with_verdicts(qdir, repo_root, rows, app._run_git,
                                                  hub_lookup=app.get_hub_data_provider().hub_for_branch)
    rows.sort(key=lambda b: b["pushedAt"])
    return rows, fetched_at
