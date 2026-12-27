"""Merge-gate rows for ONE branch and its hub siblings, built fresh on each call.

merge_gate_rows(branch) returns (rows, fetched_at) for the active project. It does the same fetch and ref
listing as app._build_unmerged_branch_list and the same held-hub and sibling-conflict steps, but it builds a row
only for the wanted branch and for the pushed agent/ refs that are named by the pieces of its hub. The merge
gate (routes/pipeline_1_more.py) calls it.

It leaves out the verdict step of the full list on purpose: that step records and clears verdicts and needs
every branch to do so, and the gate reads no verdict. These rows therefore carry no verdict fields.

The helpers are read from the running app module when the function is called, never at import time, so this
module does not import app and app does not import it either.

SAFE FALLBACK: when the hub's pieces cannot be matched to refs with certainty, a pushed branch may belong to the
hub without being one of its pieces, or a sibling row cannot be built, the function returns list_unmerged_branches(force=True) and its fetch time, exactly as the merge gate
did before this module existed. A missing or already merged branch returns no row, so the caller refuses as
it does today.
"""

import time
from pathlib import Path

from app_branch_helpers import _TASK_TRAILER_RE

_FOR_EACH_REF_FORMAT = "--format=%(refname:short)%09%(objectname)%09%(committerdate:iso-strict)%09%(subject)"


def _fallback_full_list(app):
    rows = app.list_unmerged_branches(force=True)
    with app._branch_cache_lock:
        fetched_at = app._branch_fetch_state["at"]
    return rows, fetched_at


def _may_have_other_members(app, repo_root, main_branch, hub, refs, piece_refs):
    """True when a pushed branch outside the hub's pieces may belong to the hub: the hub's own branch, a branch named after a sub-task, or a
    branch with a commit whose `Task:` trailer names a sub-task. The full list groups such a branch with the hub, so the caller must read it."""
    import hub_index
    if not hub_index.enabled():
        return True  # the old lookup also matches a sub-task's own `branch` field, which the hub summary does not carry
    task_ids = {st.get("id") for st in hub.get("subTasks") or [] if isinstance(st, dict) and st.get("id")}
    named = {f"origin/agent/{task_id}" for task_id in task_ids}
    if hub.get("branch"):
        named.add(f"origin/{hub['branch']}")
    if (named & set(refs)) - piece_refs:
        return True
    log = app._run_git(["log", "--format=%H%x1f%b%x1e", "--glob=refs/remotes/origin/agent/*", "--not", f"origin/{main_branch}"], repo_root)
    for entry in log.split("\x1e"):
        sha, _, body = entry.strip().partition("\x1f")
        if not sha or not task_ids.intersection(_TASK_TRAILER_RE.findall(body)):
            continue
        holders = app._run_git(["for-each-ref", "--contains", sha, "--format=%(refname:short)", "refs/remotes/origin/agent/"], repo_root)
        if set(holders.split()) - piece_refs:
            return True
    return False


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
    app._run_git(["fetch", "origin", "--prune"], repo_root, timeout=app._ACTION_FETCH_TIMEOUT_SECONDS)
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
        try:
            if _may_have_other_members(app, repo_root, main_branch, hub, refs, {f"origin/{b}" for b in pieces.values()}):
                return _fallback_full_list(app)
        except RuntimeError:
            return _fallback_full_list(app)
        for sibling in sibling_branches:
            sibling_row = build(f"origin/{sibling}")
            if sibling_row is None:
                return _fallback_full_list(app)
            rows.append(sibling_row)

    # (c) The held-hub and sibling-conflict steps, in the same order as _build_unmerged_branch_list; its verdict step is left out (see the module text).
    listed, _held = app.partition_held_hub_branches(rows)  # held list deliberately not stored
    rows = listed
    app._annotate_hub_sibling_conflicts(repo_root, rows)
    rows.sort(key=lambda b: b["pushedAt"])
    return rows, fetched_at
