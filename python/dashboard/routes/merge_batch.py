"""POST /api/git/branches/merge-batch: merge a list of branches of one project with ONE push, or change nothing.

Every branch passes what a single merge passes: the main-push gate (main_push_rules.assert_main_push_ready, for the exact sha the caller names) and
_validate_and_authorize_merge. There is no force option and no owner-button marker: a batch never records a verdict. Then, under the one apply lock, a
throwaway worktree is cut from origin/<main>, each named sha gets its own merge commit in the given order, and the result is pushed once. Any refusal,
moved head or conflict answers 409 with the branch's name before the push, so the remote base is as it was and the caller can merge one at a time.
"""
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

from flask import Blueprint, abort, jsonify, request

import reload_hold
from routes import pipeline_1_more as single

merge_batch_bp = Blueprint("merge-batch-bp", __name__)


class BatchRefused(Exception):
    """One branch stops the whole batch; nothing was pushed."""

    def __init__(self, branch, reason, code="refused"):
        super().__init__(reason)
        self.branch, self.reason, self.code = branch, str(reason), code


def _read_items(body):
    """The [(branch, sha)] of the request, or a sentence saying what is wrong with it."""
    rows = body.get("branches") if isinstance(body, dict) else None
    if not isinstance(rows, list) or not rows:
        return None, "branches must be a list with at least one {branch, sha}"
    items = []
    for row in rows:
        branch, sha = (row.get("branch"), row.get("sha")) if isinstance(row, dict) else (None, None)
        if not (isinstance(branch, str) and branch and isinstance(sha, str) and len(sha) == 40 and all(c in "0123456789abcdef" for c in sha)):
            return None, "every entry needs a branch and its full 40-character sha"
        items.append((branch, sha))
    if len({b for b, _ in items}) != len(items):
        return None, "a branch is listed twice"
    return items, None


def _authorize(repo_root, qdir, scope, branch, sha):
    """The single merge's two checks for one branch, at the sha the caller names; returns the single route's context."""
    from app import _run_git
    from main_push_rules import MainPushNotReady, assert_main_push_ready
    from main_push_safe_class import read_diff_facts
    try:
        context = single._validate_and_authorize_merge(repo_root, branch, False, scope)
        assert_main_push_ready(qdir, branch, sha, caller="dashboard-merge-batch", task_id=branch.removeprefix("agent/"),
                               diff_facts_loader=lambda: read_diff_facts(_run_git, repo_root, sha))
    except MainPushNotReady as exc:
        raise BatchRefused(branch, exc, MainPushNotReady.code) from exc
    except (LookupError, PermissionError) as exc:
        raise BatchRefused(branch, exc.args[0] if exc.args else exc) from exc
    return context


def _merge_all(repo_root, qdir, main_branch, items, contexts):
    """Fetch, check every head, make the merge commits in a throwaway worktree and push once. Returns {branch: snapshot} for the removal records."""
    from app import _ACTION_FETCH_TIMEOUT_SECONDS, _run_git, logger
    from branch_removals import snapshot_branch
    _run_git(["fetch", "origin"], repo_root, timeout=_ACTION_FETCH_TIMEOUT_SECONDS)
    for branch, sha in items:
        head = _run_git(["ls-remote", "origin", f"refs/heads/{branch}"], repo_root).split()
        if not head or head[0] != sha:
            raise BatchRefused(branch, f"the branch head is {head[0] if head else 'gone'}, not {sha}", "head_moved")
    snapshots = {}
    for branch, _sha in items:
        try:
            snapshots[branch] = snapshot_branch(_run_git, repo_root, main_branch, branch, None, qdir, keep_ref=False)
        except Exception as exc:  # noqa: BLE001 -- as in the single merge: a missing snapshot never stops it
            logger.warning("Non-fatal: could not snapshot %r before merging it: %s", branch, exc)
    tmp = tempfile.mkdtemp(prefix="am-merge-batch-")
    wt = os.path.join(tmp, "wt")
    try:
        _run_git(["worktree", "add", "--detach", wt, f"origin/{main_branch}"], repo_root)
        for branch, sha in items:
            try:
                _run_git(["merge", "--no-ff", sha, "-m", f"Merge {contexts[branch]['match']['title']} (via dashboard)"], wt)
            except RuntimeError as exc:
                raise BatchRefused(branch, single._merge_conflict_error(contexts[branch]["match"], main_branch, exc), "conflict") from exc
        _run_git(["push", "origin", f"HEAD:{main_branch}"], wt)
    finally:
        try:
            _run_git(["worktree", "remove", "--force", wt], repo_root)
        except (RuntimeError, subprocess.TimeoutExpired) as exc:
            logger.warning("Non-fatal: could not remove the temp merge worktree %s: %s", wt, exc)
        shutil.rmtree(tmp, ignore_errors=True)
        try:
            _run_git(["worktree", "prune"], repo_root)
        except (RuntimeError, subprocess.TimeoutExpired):
            pass
    return snapshots


def _delete_merged_branch(repo_root, qdir, main_branch, branch, snapshot):
    """Remove the merged remote branch and record it, as the single merge does."""
    from app import _run_git
    from branch_removals import record_branch_removal
    _run_git(["push", "origin", "--delete", branch], repo_root)
    record_branch_removal(qdir, branch, "merged", task_id=branch.removeprefix("agent/"), detail=f"merged into {main_branch} via the dashboard (batch)",
                          actor="dashboard-merge-batch", snapshot=snapshot or None)


def _sync_and_rescan(repo_root, scope, main_branch, branches, last_context):
    """The list and checkout step, once for the whole batch."""
    from app import PACKAGE_ROOT, _invalidate_branch_cache, _run_git
    if scope is None:
        for branch in branches[:-1]:
            _invalidate_branch_cache(refetch=False, drop_branch=branch)
    result = single._apply_post_merge_side_effects(last_context)
    if scope is None and os.path.realpath(str(repo_root)) != os.path.realpath(str(PACKAGE_ROOT)):
        import project_checkout_sync  # the single merge moves the active project's checkout itself; the batch works in a throwaway worktree
        return project_checkout_sync.sync_project_checkout(Path(repo_root), main_branch, _run_git)
    return result


@merge_batch_bp.route("/api/git/branches/merge-batch", methods=["POST"])
@reload_hold.held_until_sent
def api_git_merge_batch():
    from app import _acquire_apply_lock, _release_apply_lock, get_active_repo_root, logger, queue_dir
    import branch_projects
    active = get_active_repo_root()
    if not active:
        abort(404, description="no active project -- AGENT_MANAGER_REPO_ROOT is not resolvable")
    body = request.get_json(silent=True) or {}
    items, wrong = _read_items(body)
    if wrong:
        return jsonify({"succeeded": False, "reason": wrong}), 400
    try:
        scope = branch_projects.resolve_scope(request.args.get("project") or body.get("project"), str(active))
    except LookupError as exc:
        abort(404, description=str(exc))
    repo_root, qdir = (scope["repoPath"], scope["qdir"]) if scope else (Path(active), queue_dir())

    step, pushing = "checking the branches", False
    try:
        contexts = {branch: _authorize(repo_root, qdir, scope, branch, sha) for branch, sha in items}
        main_branch = contexts[items[0][0]]["main_branch"]
        for branch, _sha in items:
            if contexts[branch]["main_branch"] != main_branch:
                raise BatchRefused(branch, f"it merges into {contexts[branch]['main_branch']}, the batch into {main_branch}")
        try:
            lock_fd = _acquire_apply_lock()
        except RuntimeError:
            return jsonify({"succeeded": False, "reason": "the pipeline is mid-apply, try again in a few seconds"}), 409
        step, pushing = "merging the batch", True
        try:
            snapshots = _merge_all(repo_root, qdir, main_branch, items, contexts)
            warnings = []
            for branch, _sha in items:
                single._guarded_post_merge_step(f"deleting the merged branch {branch}", warnings,
                                                lambda b=branch: _delete_merged_branch(repo_root, qdir, main_branch, b, snapshots.get(b)))
        finally:
            _release_apply_lock(lock_fd)
    except BatchRefused as exc:
        return jsonify({"succeeded": False, "branch": exc.branch, "reason": exc.reason, "code": exc.code}), 409
    except subprocess.TimeoutExpired as exc:
        return single._git_busy_response(step, exc, changed=pushing)
    except RuntimeError as exc:
        return single._git_error_response(exc)

    # The push landed: from here a failed step is a warning, never a failed answer.
    names = [branch for branch, _sha in items]
    live_sync = single._guarded_post_merge_step("syncing the dashboard checkout", warnings,
                                                lambda: _sync_and_rescan(repo_root, scope, main_branch, names, contexts[names[-1]]))
    for branch in names:
        single._guarded_post_merge_step(f"stamping the task record of {branch}", warnings,
                                        lambda b=branch: single._record_merge_in_task_file(b, main_branch, scope["qdir"] if scope else None))
        single._guarded_post_merge_step(f"closing the task log of {branch}", warnings,
                                        lambda b=branch: single._record_merge_in_task_log(repo_root, b, main_branch, scope["qdir"] if scope else None))
    # Once for the whole batch, after every task record is stamped; the merger restarts the plugins named here.
    restart_needed, _pluginsBehindS, _pluginsChecked = single._plugins_behind_after_merge(logger)
    return jsonify({"succeeded": True, "branches": names, "mainBranch": main_branch, "liveSync": live_sync or {"synced": False}, "warnings": warnings, "restartNeeded": restart_needed})
