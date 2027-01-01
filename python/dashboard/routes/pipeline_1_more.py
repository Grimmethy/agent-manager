from flask import Blueprint, abort, jsonify, request

import hashlib
import os
import time
from pathlib import Path
from datetime import datetime, timedelta, timezone
import json
import subprocess, drain_registry, stale_branch_lookup, reload_hold, drafted_env   # drain_registry: the detached plugin drains (python/dashboard/drain_registry.py); edits here stay line-neutral, the functions below are size-ratcheted

# The app.py helpers these views call (ENV_FILE_PATH, _COMMIT_LOG_FIELD_SEP, _COMMIT_LOG_RECORD_SEP, _TASK_TRAILER_RE, _acquire_apply_lock, _archive_task_file, _find_task_log_anywhere, _find_task_record_anywhere, _invalidate_branch_cache, _pipeline_running, _pipeline_stoppable, _release_apply_lock, _run_git, _start_pipeline, _stop_pipeline, _summarize_task_record, _sync_live_checkout, get_active_repo_root, get_hub_data_provider, get_pipeline_dir, list_unmerged_branches, logger, queue_dir, read_env_file, read_json_safe) are
# imported lazily inside each view: app.py imports THIS module to register the
# blueprint, so a top-level `from app import ...` is a circular import that only
# fails when app.py is the entrypoint (how the dashboard runs). By the time a view
# runs, app.py is fully initialised and the import is just a dict lookup. (Same
# pattern as routes/concepts.py, routes/second_brain.py, routes/reports.py.)

pipeline_1_more_bp = Blueprint("pipeline-1-more-bp", __name__); import forge_mode; forge_mode.register(pipeline_1_more_bp)   # adds GET/POST /api/pipeline/forge-mode (python/dashboard/forge_mode.py); one line so the size-ratcheted functions here stay as they are


def _get_project_tests_command(repo_root: Path) -> str | None:
    """Read the 'testsCommand' field from projects.json for the given repo root.
    
    Returns the command string if configured, None otherwise.
    Each project keeps its own projects.json at its repo root (or one directory up).
    """
    import json
    
    # Check both repo_root and its parent for projects.json
    candidates = [repo_root / "projects.json", (repo_root.parent) / "projects.json"]
    projects_path = None
    for candidate in candidates:
        if candidate.is_file():
            projects_path = candidate
            break
    
    if not projects_path:
        return None
    
    try:
        projects = json.loads(projects_path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return None
    
    if not isinstance(projects, list):
        return None
    
    # Find the project matching this repo root
    for project in projects:
        if not isinstance(project, dict):
            continue
        repo_path = project.get("repoRoot") or project.get("path")
        if not repo_path:
            continue
        # Normalize paths for comparison
        try:
            if Path(repo_path).resolve() == repo_root.resolve():
                return project.get("testsCommand")
        except (OSError, ValueError):
            # If resolve fails (e.g., path doesn't exist), do a simple string compare
            if str(repo_path) == str(repo_root):
                return project.get("testsCommand")
    
    return None


def _run_project_tests(worktree_path: str, tests_command: str) -> dict:
    """Run the project's tests command in the given worktree.
    
    Returns a dict with:
    - passed: bool
    - output: str (stdout+stderr combined)
    - returncode: int
    """
    import subprocess
    
    try:
        result = drafted_env.run(tests_command, worktree_path)  # 5 minute timeout
        combined = (result.stdout or "") + (result.stderr or "")
        return {
            "passed": result.returncode == 0,
            "output": combined,
            "returncode": result.returncode,
        }
    except subprocess.TimeoutExpired:
        return {
            "passed": False,
            "output": "Tests timed out after 5 minutes",
            "returncode": -1,
        }
    except Exception as e:
        return {
            "passed": False,
            "output": f"Test execution failed: {str(e)}",
            "returncode": -1,
        }


def _record_held_merge_history(repo_root: Path, branch: str, main_branch: str):
    """Record a history line on the owning hub for this early merge.
    
    Best-effort: if we can't find the hub or write the history, silently continue.
    No logging to avoid circular import with app.
    """
    import json
    from datetime import datetime, timezone
    
    # Try to find the hub task by looking at the branch's trailers
    hub_task_id = None
    try:
        log_output = subprocess.run(
            ["git", "log", f"origin/{main_branch}..origin/{branch}", "--format=%b"],
            cwd=str(repo_root),
            capture_output=True,
            text=True,
            timeout=10,
        )
        if log_output.returncode == 0:
            # Extract Task: trailers from commit messages
            import re
            task_re = re.compile(r"^Task:\s*(\S+)", re.MULTILINE)
            trailers = task_re.findall(log_output.stdout)
            if trailers:
                hub_task_id = trailers[0]
    except Exception:
        pass
    
    # Fallback: if no trailers found, look for any task file in done/
    if not hub_task_id:
        done_dir = repo_root / "queue" / "done"
        if done_dir.is_dir():
            task_files = list(done_dir.glob("*.json"))
            if task_files:
                # Use the first task file found
                hub_task_id = task_files[0].stem
    
    if not hub_task_id:
        return
    
    hub_path = repo_root / "queue" / "done" / f"{hub_task_id}.json"
    
    if not hub_path.is_file():
        return
    
    try:
        data = json.loads(hub_path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            return
        
        history = data.get("history")
        if not isinstance(history, list):
            history = data["history"] = []
        
        history.append({
            "stage": "earlyMerge",
            "at": datetime.now(timezone.utc).isoformat(),
            "detail": f"held branch {branch} merged early into {main_branch}",
        })
        
        hub_path.write_text(json.dumps(data, indent=2), encoding="utf-8")
    except (OSError, json.JSONDecodeError):
        pass


def _record_stuck_copy_after_merge(repo_root: Path, pipeline_dir, logger):
    """After a merge, record whether this repo's running copy is stuck (ahead AND behind) via src/stuck-copies.js.
    Read-only on git. Best-effort: a failure is logged and never fails the merge; an unreadable copy is recorded as unknown by the script."""
    script = Path(__file__).resolve().parents[3] / "src" / "stuck-copies.js"
    try:
        res = subprocess.run(
            ["node", str(script), "record", repo_root.name, str(repo_root), str(pipeline_dir)],
            capture_output=True, text=True, timeout=30,
        )
        if res.returncode != 0:
            logger.warning("stuck-copies record failed for %s: %s", repo_root, (res.stderr or "").strip()[:300])
    except Exception as e:
        logger.warning("stuck-copies record could not run for %s: %s", repo_root, e)


def _read_stuck_copies(pipeline_dir) -> list:
    """Records in <pipeline_dir>/stuck-copies.json, sorted by repo. A missing file is an empty list; a malformed one raises."""
    path = Path(pipeline_dir) / "stuck-copies.json"
    if not path.is_file():
        return []
    data = json.loads(path.read_text(encoding="utf-8"))
    entries = data.get("entries") if isinstance(data, dict) and data.get("version") == 1 else None
    if not isinstance(entries, dict):
        raise ValueError(f"malformed stuck-copies state file: {path}")
    return [entries[k] for k in sorted(entries)]


@pipeline_1_more_bp.route("/api/git/held-hub-branches/<path:branch>/merge-early", methods=["POST"])
@reload_hold.held_until_sent
def api_git_merge_held_hub_branch_early(branch):
    """Merge a held hub branch into master early, optionally bringing downstream held branches up to date.

    Used when a held hub branch needs files from another hub's held branch (e.g. HUB0008-03 needed
    accounts.py from HUB0006's branch). Unlike the regular merge route, this:
    - Verifies the branch is a held hub branch (not just any unmerged branch)
    - Requires a testsCommand to be configured on the project
    - Runs tests on a scratch worktree before pushing
    - Optionally merges the new master into other held hub branches (alsoUpdate)
    - Never uses force push for downstream branches (fast-forward only)

    Returns {merged: bool, updated: [str], testsRun: bool} on success, 409 on refusal.
    """
    from app import (
        _acquire_apply_lock,
        _release_apply_lock,
        _run_git,
        get_active_repo_root,
        list_unmerged_branches,
        logger,
        partition_held_hub_branches,
        _detect_main_branch,
    )
    import shutil
    import tempfile

    repo_root = get_active_repo_root()
    if not repo_root:
        abort(404, description="no active project -- AGENT_MANAGER_REPO_ROOT is not resolvable")
    repo_root = Path(repo_root)

    body = request.get_json(silent=True) or {}
    also_update = body.get("alsoUpdate", []) or []
    if not isinstance(also_update, list):
        abort(400, description="alsoUpdate must be an array")

    # Acquire the apply lock (same as api_git_merge_branch)
    try:
        lock_fd = _acquire_apply_lock()
    except RuntimeError as e:
        abort(409, description=f"the pipeline is mid-apply right now -- try again in a few seconds")

    try:
        # Verify branch is a held hub branch
        branches = list_unmerged_branches(force=True)
        listed, held_groups = partition_held_hub_branches(branches)
        held_branches = []
        for g in held_groups:
            held_branches.extend(g["branches"])
        
        if branch not in held_branches:
            return jsonify({
                "succeeded": False,
                "reason": f"'{branch}' is not a currently-listed held hub branch"
            }), 409

        # Check if testsCommand is configured
        tests_command = _get_project_tests_command(repo_root)
        if not tests_command:
            return jsonify({
                "succeeded": False,
                "reason": "no tests command configured for this project -- set 'testsCommand' in projects.json"
            }), 409

        # Merge into master on a scratch worktree
        tmp_dir = tempfile.mkdtemp(prefix="am-merge-early-")
        scratch_wt = os.path.join(tmp_dir, "scratch")
        main_branch = _detect_main_branch(repo_root)
        
        try:
            # Create scratch worktree from origin/main
            _run_git(["worktree", "add", "--detach", scratch_wt, f"origin/{main_branch}"], repo_root)
            
            # Merge the held branch
            try:
                _run_git(["merge", "--no-ff", f"origin/{branch}", "-m", f"Merge {branch} (early merge via dashboard)"], scratch_wt)
            except RuntimeError as e:
                # Abort the merge and clean up
                subprocess.run(["git", "merge", "--abort"], cwd=scratch_wt, capture_output=True, timeout=15)
                return jsonify({
                    "succeeded": False,
                    "reason": f"merge conflict: {str(e)}"
                }), 409

            # Run tests on the merged result
            test_output = _run_project_tests(scratch_wt, tests_command)
            if not test_output.get("passed"):
                return jsonify({
                    "succeeded": False,
                    "reason": f"tests failed: {test_output.get('output', '')[:500]}",
                    "testsRun": True,
                    "testsOutput": test_output.get("output", "")
                }), 400

            # Push merged result to origin/main
            _run_git(["push", "origin", f"HEAD:{main_branch}"], scratch_wt)
            
            updated = []
            tests_run = True

            # For each alsoUpdate branch, merge new master into it
            for update_branch in also_update:
                if update_branch not in held_branches:
                    logger.warning("alsoUpdate branch %r is not a held hub branch, skipping", update_branch)
                    continue
                
                update_tmp_dir = tempfile.mkdtemp(prefix="am-update-")
                update_wt = os.path.join(update_tmp_dir, "wt")
                try:
                    # Create scratch worktree from the update branch
                    _run_git(["worktree", "add", "--detach", update_wt, f"origin/{update_branch}"], repo_root)
                    
                    # Merge main into it (fast-forward only, never force)
                    try:
                        _run_git(["merge", "--ff-only", f"origin/{main_branch}"], update_wt)
                    except RuntimeError as e:
                        logger.warning("Could not fast-forward %r with main: %s", update_branch, e)
                        continue
                    
                    # Run tests on the updated branch
                    update_test_output = _run_project_tests(update_wt, tests_command)
                    if not update_test_output.get("passed"):
                        logger.warning("Tests failed on %r after updating with main, not pushing", update_branch)
                        continue
                    
                    # Push (fast-forward only)
                    _run_git(["push", "origin", f"HEAD:{update_branch}"], update_wt)
                    updated.append(update_branch)
                finally:
                    # Clean up scratch worktree
                    try:
                        _run_git(["worktree", "remove", "--force", update_wt], repo_root)
                    except RuntimeError:
                        pass
                    shutil.rmtree(update_tmp_dir, ignore_errors=True)

            # Record whether the running copy of this repo is now stuck (ahead and behind) after the merge.
            from app import get_pipeline_dir
            _record_stuck_copy_after_merge(repo_root, get_pipeline_dir(), logger)

            # Record history on the owning hub
            _record_held_merge_history(repo_root, branch, main_branch)

            return jsonify({
                "succeeded": True,
                "merged": True,
                "updated": updated,
                "testsRun": tests_run,
                "branch": branch,
                "mainBranch": main_branch
            })
        finally:
            # Clean up the main scratch worktree
            try:
                _run_git(["worktree", "remove", "--force", scratch_wt], repo_root)
            except RuntimeError:
                pass
            shutil.rmtree(tmp_dir, ignore_errors=True)
            try:
                _run_git(["worktree", "prune"], repo_root)
            except RuntimeError:
                pass
    finally:
        _release_apply_lock(lock_fd)


def _registered_projects_payload():
    """Read-only list of projects.json entries for the browser: {label, repoRoot, realRoot?}.
    Re-reads the registry on every call (no cache). pipelineDir/domainsPath are not exposed."""
    from app import read_project_registry
    out = []
    for e in read_project_registry() or []:
        root = e.get("repoRoot") if isinstance(e, dict) else None
        if not isinstance(root, str) or not root.strip():
            continue
        item = {"label": e.get("label") or os.path.basename(root.rstrip("/\\")) or root, "repoRoot": root}
        try:
            item["realRoot"] = os.path.realpath(root)
        except (OSError, ValueError):
            pass
        out.append(item)
    return out


def _active_apply_fields(active_root):
    """applyMode ('dedicated' only for an exact registry match, else 'in-place') and the hand-set applyRepoRoot
    ('' when absent) for the ACTIVE project's registry entry. Reads projects.json through app.read_project_registry."""
    from app import read_project_registry
    entry = {}
    if active_root:
        want = os.path.realpath(str(active_root))
        for e in read_project_registry() or []:
            if isinstance(e, dict) and isinstance(e.get("repoRoot"), str) and os.path.realpath(e["repoRoot"]) == want:
                entry = e
                break
    apply_root = entry.get("applyRepoRoot")
    return {
        "applyMode": "dedicated" if entry.get("applyMode") == "dedicated" else "in-place",
        "applyRepoRoot": apply_root if isinstance(apply_root, str) else "",
    }


@pipeline_1_more_bp.route("/api/pipeline/status")
def api_pipeline_status():
    from app import ENV_FILE_PATH, _pipeline_running, _pipeline_stoppable, get_active_repo_root, queue_dir, read_env_file
    from routes.shared_misc import _parse_failure_records
    env = read_env_file(ENV_FILE_PATH)
    running = _pipeline_running()
    return jsonify({
        "activeRepoRoot": get_active_repo_root(),
        "running": running, "drains": drain_registry.running_drains(), "registeredProjects": _registered_projects_payload(),
        "parseFailures": len(_parse_failure_records(queue_dir())),
        # "stoppable" is looser than "running": true whenever a real daemon process
        # exists, even if every heartbeat says otherwise. The frontend gates its Stop
        # control on (running || stoppable) so a wrong "running" can never hide the only
        # way to stop a live pipeline from the UI (2026-08-30 incident).
        "stoppable": True if running else (_pipeline_stoppable() or bool(drain_registry.running_drains())),
        # Which job types actually run is no longer a bundled "mode" -- see /api/job-types.
        # includeApply/skipPush are the two run-specific safety toggles that used to be
        # implied by mode; they're per-repoRoot and persisted the same way REPO_ROOT is.
        "includeApply": env.get("AGENT_MANAGER_INCLUDE_APPLY", "false") == "true",
        "skipPush": env.get("AGENT_MANAGER_APPLY_SKIP_PUSH", "true") == "true",
        **_active_apply_fields(get_active_repo_root()),
    })


@pipeline_1_more_bp.route("/api/pipeline/start", methods=["POST"])
def api_pipeline_start():
    """The Project tab's entry point. includeApply controls whether apply-runner.ps1 runs
    at all (False = nothing can touch the target repo's files or git history, the safest
    setting). skipPush no longer prevents pushing -- src/apply-task.js's applyTask() now
    always pushes applied work regardless (an unpushed branch was a real durability risk,
    confirmed live 2026-08-16/17: ~300 were silently lost to a bulk local branch cleanup
    over time). What it still controls: whether the local checkout returns to main after
    each apply, or stays on the applied branch for inspection. Which job TYPES run is no
    longer chosen here -- see /api/job-types, a top-level setting independent of which
    project this starts against."""
    from app import _pipeline_running, _start_pipeline
    if _pipeline_running():
        return jsonify({"started": False, "reason": "a pipeline is already running -- stop it first"}), 409

    body = request.get_json(silent=True) or {}
    raw_path = (body.get("path") or "").strip()
    if not raw_path:
        abort(400, description="path is required")
    if not Path(raw_path).is_dir():
        abort(404, description="path does not exist")

    include_apply = bool(body.get("includeApply", False))
    skip_push = bool(body.get("skipPush", True))

    result = _start_pipeline(raw_path, include_apply, skip_push)
    status_code = 200 if result.get("started") else 501
    return jsonify(result), status_code


@pipeline_1_more_bp.route("/api/pipeline/stop", methods=["POST"])
def api_pipeline_stop():
    from app import _stop_pipeline
    body = request.get_json(silent=True) or {}
    force = bool(body.get("force", False))
    return jsonify({"drains_stopped": [d["name"] for d in drain_registry.running_drains()], "stopped": _stop_pipeline(force=force)})   # drains first: stop.sh is about to end them


@pipeline_1_more_bp.route("/api/git/unmerged-branches")
def api_git_unmerged_branches():
    # Served from the cache (stale-while-revalidate, see app.list_unmerged_branches): the forced full recompute took ~37 s under load, past the tab's 30 s timeout.
    from app import _branch_cache, _branch_cache_lock, _invalidate_branch_cache, branch_list_refreshing, list_unmerged_branches
    if request.args.get("kick") == "1":
        # The page was told that something that feeds the list happened (a task finished, a verdict, a merge): start the background refresh NOW instead of waiting for the
        # TTL, and still answer from the last good list. The refresh announces branch-list-changed when it finds a difference, and the page reads the list again.
        # At most one kick per window does the work (python/dashboard/branch_kick.py): the page sends one for every counts or branches event, ~6 a minute, and each used to restart the
        # recompute of all 47 projects (a git fetch per repo and ~7 git processes a second). A kick inside the window is coalesced into one trailing honour, never dropped.
        import branch_kick
        import branch_projects
        branch_kick.kick(lambda: _invalidate_branch_cache(refetch=True), branch_projects.expire_all if request.args.get("projects") == "all" else None)
    branches = list_unmerged_branches(force=False, stale_ok=True)   # never recomputes inside the request: last good list now, refresh in the background
    with _branch_cache_lock:
        filled = _branch_cache["at"]
    pending = []
    scan = None
    notices = []
    project_arg = request.args.get("project")
    projects_arg = request.args.get("projects")
    is_all = projects_arg == "all" or project_arg == "all"
    if is_all or project_arg:
        # Every registered project, active first, each row tagged with its `project`. The default (no param) stays the active project's bare list: the verdict/merge
        # tooling and the verify-unmerged-branches skill read it and act on the active repo only.
        import branch_projects
        from app import get_active_repo_root
    if is_all:
        rows, pending, notices = branch_projects.combined_branches_with_notices(branches, get_active_repo_root())
        branches = rows
        scan = branch_projects.scan_status()
    elif project_arg:
        # Single project by label or repoRoot. Lazy: only fetch that one project's branches.
        import branch_projects
        active_root = get_active_repo_root()
        if not active_root:
            return jsonify({"error": "no active project -- AGENT_MANAGER_REPO_ROOT is not resolvable", "project": project_arg}), 404
        matched = None
        for p in branch_projects.registered_projects(active_root):
            if p["label"] == project_arg or os.path.realpath(p["repoRoot"]) == os.path.realpath(project_arg):
                matched = p
                break
        if not matched:
            return jsonify({"error": f"unknown project: '{project_arg}'", "project": project_arg}), 404
        if os.path.realpath(matched["repoRoot"]) == os.path.realpath(active_root):
            # The active project: its rows are the full active list (`branches`), never the other-projects cache, which has no entry for the active repo.
            tag = {"label": matched["label"], "repoRoot": matched["repoRoot"], "active": True}
            branches = [{**b, "project": tag} for b in branches if not (b.get("project") or {}).get("repoRoot") or os.path.realpath(b["project"]["repoRoot"]) == os.path.realpath(active_root)]
        else:
            other_branches = []
            with branch_projects._lock:
                cache_entry = branch_projects._state["cache"].get(os.path.realpath(matched["repoRoot"]))
            if cache_entry and cache_entry.get("branches"):
                other_branches = cache_entry["branches"]
            else:
                # Trigger a refresh for this single project
                branch_projects.request_refresh(matched["repoRoot"])
            branches = [{**b, "project": {"label": matched["label"], "repoRoot": matched["repoRoot"], "active": False}} for b in other_branches]
    resp = jsonify({"branches": branches, "scan": scan, "notices": notices} if scan is not None else {"branches": branches, "notices": notices})
    resp.headers["X-Branch-Cache-Age"] = str(max(0, int(time.time() - filled))) if filled else "0"
    resp.headers["X-Branch-Projects-Pending"] = ",".join(pending)
    resp.headers["X-Branch-Refreshing"] = "1" if branch_list_refreshing() else "0"
    # The tab polls this every 15 s and the ~140 KB list is almost always unchanged: tag it so an unchanged list is answered with a body-less 304 (the browser revalidates by itself
    # under no-cache). The pending header is part of the tag because the tab reads it (branchProjectsPending); the cache-age header changes every call and is left out.
    resp.headers["Cache-Control"] = "no-cache"
    resp.set_etag(hashlib.sha256(resp.get_data() + b"\0" + resp.headers["X-Branch-Projects-Pending"].encode() + b"\0" + resp.headers["X-Branch-Refreshing"].encode()).hexdigest())
    return resp.make_conditional(request)


@pipeline_1_more_bp.route("/api/git/unmerged-branches/scan-project", methods=["POST"])
def api_git_scan_project():
    """Scan one project immediately, ahead of the queue. Takes ?project=<label or repoRoot>.

    Returns the cached entry for that project (branches + error) after the scan completes (blocking
    up to BRANCH_SCAN_TIMEOUT_S). If the project is not registered, returns 404 with an error entry.
    """
    import branch_projects
    project_param = request.args.get("project") or (request.get_json(silent=True) or {}).get("project")
    if not project_param:
        return jsonify({"label": "", "error": "missing ?project=<label or repoRoot>"}), 400
    entry, err = branch_projects.scan_one_now(project_param)
    if entry is None:
        return jsonify({"label": project_param, "error": err}), 404
    if err:
        return jsonify({"label": entry.get("label") or project_param, "error": err}), 200
    return jsonify({
        "label": entry.get("label") or project_param,
        "branches": entry.get("branches") or [],
        "at": entry.get("at"),
    }), 200


@pipeline_1_more_bp.route("/api/git/stale-branch-candidates")
def api_git_stale_branch_candidates():
    """Read-only: unmerged branches far behind main that no live owner covers (see branch_staleness.py).
    Rows come from the same cached list the unmerged-branches route serves (already verdict-enriched) plus
    the other registered projects. This view performs no writes."""
    import json
    import branch_projects
    import branch_staleness
    from app import _find_task_record_anywhere, get_active_repo_root, get_pipeline_dir, list_unmerged_branches
    repo_root = get_active_repo_root()
    if not repo_root:
        abort(404, description="no active project -- AGENT_MANAGER_REPO_ROOT is not resolvable")
    qdir = Path(get_pipeline_dir()) / "queue"
    branches = list_unmerged_branches(force=False, stale_ok=True)
    branches, _pending, _notices = branch_projects.combined_branches_with_notices(branches, repo_root)

    def find_by_id(task_id):
        data, _state = _find_task_record_anywhere(qdir, task_id)
        return data

    def find_by_sha(head_sha):
        for f in sorted((qdir / "done").glob("*.json")):
            try:
                data = json.loads(f.read_text())
            except (OSError, ValueError):
                continue
            if isinstance(data, dict) and data.get("headSha") == head_sha:
                return data
        return None

    threshold = branch_staleness.stale_threshold(os.environ)
    return jsonify(branch_staleness.stale_candidates(branches, threshold, find_by_id, find_by_sha))


@pipeline_1_more_bp.route("/api/git/held-hub-branches")
def api_git_held_hub_branches():
    """Hubs with built-but-unlisted children, so the tab can say what each is waiting on."""
    from app import branch_list_refreshing, held_hub_cache_age, list_held_hub_groups
    resp = jsonify(list_held_hub_groups(include_other_projects=request.args.get("projects") == "all"))
    resp.headers["X-Branch-Cache-Age"] = str(held_hub_cache_age())
    resp.headers["X-Branch-Refreshing"] = "1" if branch_list_refreshing() else "0"
    return resp


@pipeline_1_more_bp.route("/api/git/stuck-copies")
def api_git_stuck_copies():
    """Running copies stuck by an unpushed commit (ahead AND behind) and unreadable ones, from the state written after each merge."""
    from app import get_pipeline_dir
    return jsonify(_read_stuck_copies(get_pipeline_dir()))


@pipeline_1_more_bp.route("/api/git/branches/<path:branch>/commits")
def api_git_branch_commits(branch):
    """Full commit history for one pushed-but-unmerged branch, ahead of mainBranch --
    the Unmerged Branches tab previously only ever showed the tip commit's subject line,
    so selecting a multi-commit branch gave no way to see what it actually did short of
    a manual `git log` on the box running the dashboard."""
    from app import _COMMIT_LOG_FIELD_SEP, _COMMIT_LOG_RECORD_SEP, _TASK_TRAILER_RE, _find_task_log_anywhere, _find_task_record_anywhere, _run_git, _summarize_task_record, get_active_repo_root, get_hub_data_provider, get_pipeline_dir, list_unmerged_branches
    repo_root = get_active_repo_root()
    if not repo_root:
        abort(404, description="no active project -- AGENT_MANAGER_REPO_ROOT is not resolvable")
    repo_root = Path(repo_root)
    pipeline_dir = get_pipeline_dir()

    # Same "only act on what we ourselves already offered" gate api_git_merge_branch
    # uses -- never trust a caller-supplied branch string as a raw git ref beyond what
    # this process already enumerated itself.
    other_root = request.args.get("project")
    if other_root and os.path.realpath(other_root) != os.path.realpath(str(repo_root)):
        # A branch of another registered project (the tab's all-projects view): same gate against THAT project's cached list, read from its own repo and queue.
        import branch_projects
        real, match = branch_projects.find_other_project_branch(other_root, branch)
        if not match:
            abort(404, description=f"'{branch}' is not a currently-listed branch of project '{other_root}'")
        repo_root = Path(real)
        project = next((p for p in branch_projects.registered_projects(str(repo_root)) if p["repoRoot"] == real), None)
        pipeline_dir = Path(project["pipelineDir"]) if project else repo_root
    else:
        branches = list_unmerged_branches(force=False)
        match = next((b for b in branches if b["branch"] == branch), None)
        if not match:
            abort(404, description=f"'{branch}' is not a currently-listed, pushed-but-unmerged agent/* branch")

    main_branch = match["mainBranch"]
    fmt = _COMMIT_LOG_FIELD_SEP.join(["%H", "%an", "%aI", "%s", "%b"]) + _COMMIT_LOG_RECORD_SEP
    try:
        raw = _run_git(
            ["log", f"origin/{main_branch}..origin/{branch}", f"--format={fmt}"],
            repo_root,
        )
    except RuntimeError as e:
        abort(502, description=f"git log failed: {e}")

    commits = []
    for record in raw.split(_COMMIT_LOG_RECORD_SEP):
        if not record.strip("\n"):
            continue
        parts = record.lstrip("\n").split(_COMMIT_LOG_FIELD_SEP)
        if len(parts) != 5:
            continue
        sha, author, date, subject, body = parts
        commits.append({
            "sha": sha,
            "author": author,
            "date": date,
            "subject": subject,
            "body": body.strip("\n"),
        })

    # Join each commit back to its originating task's REAL pipeline log via the
    # `Task: <id>` trailer -- the commit body alone is just the final message, not the
    # plan / draft tiers / review votes / disposition the operator actually wants when
    # deciding whether to merge. Plus the owning coordinator hub, if any.
    qdir = (pipeline_dir / "queue") if pipeline_dir else None
    commit_task_ids = []
    for c in commits:
        m = _TASK_TRAILER_RE.search(c["body"] or "")
        tid = m.group(1) if m else None
        c["taskId"] = tid
        c["task"] = None
        if tid:
            if tid not in commit_task_ids:
                commit_task_ids.append(tid)
            data, state = _find_task_record_anywhere(qdir, tid)
            if data is None:
                log_data = _find_task_log_anywhere(repo_root, tid)
                if log_data is not None:
                    data, state = log_data, "task-log"
            if data:
                c["task"] = _summarize_task_record(data, state)
    hub = get_hub_data_provider().hub_for_branch(qdir, branch, commit_task_ids)
    return jsonify({"branch": branch, "mainBranch": main_branch, "commits": commits, "hub": hub})


class MergeLockBusy(Exception):
    """The shared apply lock is held by another process (a pipeline apply mid-flight).

    Deliberately NOT a RuntimeError: api_git_merge_branch maps a RuntimeError from the git
    sequence to a 500, but lock contention has always been a retryable 409 ("try again in
    a few seconds"). A first split of this endpoint (AC-26b, 2026-09-30) let it fall
    through as a RuntimeError and silently turned that 409 into a 500."""


# --- AC-26: api_git_merge_branch is an orchestrator over the single-responsibility
# helpers below. Same lazy-import convention as every view in this file: app.py imports
# THIS module to register the blueprint, so a top-level `from app import ...` is a circular
# import; by the time a helper runs, app.py is fully initialised and the import is a dict
# lookup (and tests patch these names on `app`). ---

def _is_waived_abandoned(hub, piece):
    """True when `piece` is an abandoned piece the owner has waived (the hub's `abandonedPiecesWaived`,
    set by POST /api/hub/<id>/waive-abandoned). Such a piece is finished for the hub but its work did not
    ship, so it must not own a branch for the merge gate."""
    return piece.get("status") == "abandoned" and hub.get("abandonedPiecesWaived") is True


def _piece_for_branch(hub, branch, skipped=None):
    """The hub's live piece (its `subTasks` entry) whose branch is `branch`, or None.

    `hub["pieceBranches"]` maps piece_id -> branch name. Every entry naming `branch` is considered;
    waived-abandoned pieces are skipped (their ids are appended to `skipped` when given), and the first
    remaining match is returned. A single-branch hub, or a branch whose only pieces are waived-abandoned,
    returns None so the caller keeps the whole-hub readiness gate."""
    piece_branches = hub.get("pieceBranches") or {}
    if not isinstance(piece_branches, dict):
        return None
    subtasks = {}
    for st in hub.get("subTasks") or []:
        if isinstance(st, dict):
            subtasks.setdefault(str(st.get("id") or st.get("pieceId") or ""), st)
    for pid, b in piece_branches.items():
        if b != branch or str(pid) not in subtasks:
            continue
        st = subtasks[str(pid)]
        if _is_waived_abandoned(hub, st):
            if skipped is not None:
                skipped.append(str(pid))
            continue
        return st
    return None


def _record_waived_skips(hub, branch, skipped, scope):
    """Append one history event to the hub record for each waived-abandoned piece the merge gate skipped
    while picking the branch's owner (see _piece_for_branch). Persisted so a wrongly skipped piece can be
    found from the hub's own history. A record that cannot be read or written is logged, not silently dropped."""
    import json
    import logging
    from datetime import datetime, timezone
    from app import get_pipeline_dir
    hub_id = hub.get('id')
    if not hub_id:
        return
    qdir = Path(scope['qdir']) if scope and scope.get('qdir') else Path(get_pipeline_dir()) / 'queue'
    hub_file = qdir / 'coordinating' / f'{hub_id}.json'
    try:
        record = json.loads(hub_file.read_text(encoding='utf-8'))
    except (OSError, ValueError) as e:
        logging.getLogger(__name__).warning('could not record the waived-piece skip on %s: %s', hub_file, e)
        return
    if not isinstance(record, dict):
        return
    record.setdefault('history', []).append({
        'stage': 'waived-abandoned-skipped-by-merge-gate',
        'at': datetime.now(timezone.utc).isoformat(),
        'detail': f"waived-abandoned piece(s) {', '.join(skipped)} skipped by the merge gate for branch {branch}",
    })
    try:
        hub_file.write_text(json.dumps(record, indent=2), encoding='utf-8')
    except OSError as e:
        logging.getLogger(__name__).warning('could not record the waived-piece skip on %s: %s', hub_file, e)


def _validate_and_authorize_merge(repo_root, branch, force, scope=None):
    """Step 1: prove this branch is one THIS process itself offered, then run the two
    409 gates (unmerged hub sibling that would conflict, then a hub that is not finished).

    Returns the context dict the later helpers consume: {"match", "main_branch", "repo_root"}.
    Raises LookupError if the branch is not in a fresh list, PermissionError (the endpoint
    answers 409) if a gate blocks and the caller did not force."""

    # Never trust a caller-supplied branch string as a raw git ref beyond what THIS
    # process already enumerated itself -- re-derive the current list (cheap: cached
    # unless stale) and require an exact match, the same "only act on what we ourselves
    # already offered" gate api_task_archive/api_task_requeue's state allowlists use.
    if scope:
        import branch_projects
        branches = branch_projects.refresh_branches(scope)  # another project: gate on ITS list as it is right now
        fetched_at = time.time()  # refresh_branches raises when its fetch fails, so reaching here means it fetched
    else:
        from merge_gate_rows import merge_gate_rows  # lazy, as the other imports here
        branches, fetched_at = merge_gate_rows(branch)  # this branch and its hub siblings only, never the whole list; fetched_at is set only by a fetch that finished
    match = next((b for b in branches if b["branch"] == branch), None)
    if not match:
        raise LookupError(f"'{branch}' is not a currently-listed, pushed-but-unmerged agent/* branch")

    # A sibling branch still unmerged in the SAME coordinator hub that this branch would
    # conflict with (2026-09-16: root-caused live -- 4 sub-tasks of one hub all edited the
    # same file, each independently branched off main, so each showed willConflict:False
    # against main alone; merging them one at a time hit a real conflict on the 2nd). Block
    # and name the sibling(s) so the caller merges in dependency order (or combines them by
    # hand) rather than discovering this from an opaque git error. Checked BEFORE the
    # hub-not-finished gate below: a hub mid-decomposition is also very often the shape with
    # an unmerged sibling still pending, and that gate's own `force` would otherwise mask
    # this one (only one gate's reason is ever returned per request).
    sibling_conflicts = [s for s in (match.get("hubSiblingConflicts") or [])
                         if any(b["branch"] == s for b in branches)]
    if sibling_conflicts and not force:
        raise PermissionError(
            f"'{branch}' would conflict with still-unmerged sibling branch(es) in the same "
            f"coordinator hub: {', '.join(sibling_conflicts)}. Merge the sibling(s) first (in "
            "dependency order), or resolve the overlap by hand, rather than merging this one "
            'independently. Re-send with {"force": true} only if you have already verified '
            "the resolution."
        )

    # A branch owned by a coordinator hub that hasn't finished (a stacked file-decompose
    # branch still missing its wiring commit + integration-gate pass) is not safe to merge
    # -- doing so 404s the moved routes. Block it unless the caller explicitly forces.
    hub = match.get("hub")
    skipped_waived = []
    piece = _piece_for_branch(hub, branch, skipped_waived) if hub else None
    if skipped_waived and hub:
        _record_waived_skips(hub, branch, skipped_waived, scope)
    if piece is not None:
        # A piece branch of a hub is judged on ITS OWN readiness, not the whole hub's: a
        # ready piece merges while its hub is still coordinating. Never forced: an unready
        # piece is refused and its unmet prerequisite is named.
        if not piece.get("readyToMerge"):
            deps = [str(d) for d in (piece.get("dependsOn") or [])]
            raise PermissionError(
                f"'{branch}' is piece {piece.get('id') or piece.get('pieceId') or '?'} of coordinator "
                f"hub {hub.get('id')}, which is not ready to merge yet (phase: "
                f"{piece.get('phase') or 'unknown'}"
                + (f"; waits on piece(s): {', '.join(deps)}" if deps else "")
                + "). Merge its prerequisite piece(s) first."
            )
    elif hub and not hub.get("readyToMerge") and not force:
        prog = hub.get("progress") or {}
        gate = (hub.get("integrationGate") or {}).get("status")
        raise PermissionError(
            f"'{branch}' belongs to coordinator hub {hub.get('id')} which is not finished "
            f"({prog.get('done')}/{prog.get('total')} task(s) done"
            + (f", integration gate {gate}" if gate else "")
            + "). Merging now would ship an incomplete decomposition. Re-send with "
            '{"force": true} only if you have verified the branch is actually complete.'
        )

    # A person's record (chat or manual) on this branch's CURRENT head blocks the merge, even when forced, unless its verdict is "merge":
    # a hold, needs-work, discard, or a record whose verdict is missing or unknown.
    # The store is {branch: {sha: record}}, so only the record for match's headSha can match; a hold
    # on an older sha does not.
    head_sha = match.get("headSha")
    if head_sha:
        from app import queue_dir
        from verdict_store import _read_verdicts_strict
        qdir = (scope or {}).get("qdir") or queue_dir()
        hold = (_read_verdicts_strict(qdir).get(branch) or {}).get(head_sha)
        if isinstance(hold, dict) and hold.get("source") in ("chat", "manual") and hold.get("verdict") != "merge":
            raise PermissionError(
                f"'{branch}' carries a {hold['source']} {hold.get('verdict') or 'record without a verdict'} on its current head {head_sha}, so it "
                "cannot be merged. A person has to replace it with a merge verdict first."
            )

    return {"match": match, "main_branch": match["mainBranch"], "repo_root": repo_root, "scope": scope, "fetchedAt": fetched_at, "skippedWaivedPieces": skipped_waived}


def _merge_conflict_error(match, main_branch, merge_err):
    """The error to raise when `git merge` failed. match['willConflict']/['conflictFiles'] came from list_unmerged_branches's own merge-tree preview a moment
    ago (same request, force-refreshed above) -- if it already predicted this exact outcome, say so plainly instead of surfacing raw git stderr. Confirmed live
    2026-08-18: an add/add conflict between two independently-drafted candidate docs produced exactly this kind of opaque failure with no indication of WHICH
    files or WHY. Returns the exception to raise (the original when the preview did not predict it)."""
    if match.get("willConflict") and match.get("conflictFiles"):
        files = ", ".join(match["conflictFiles"])
        err = RuntimeError(
            f"conflicts with {main_branch} on: {files} -- this was flagged before you clicked merge; "
            f"resolve by hand (e.g. combine both versions) rather than retrying, retrying will fail the same way"
        )
        err.__cause__ = merge_err
        return err
    return merge_err


def _merge_in_temp_worktree(repo_root, main_branch, match):
    """Merge origin/<branch> into origin/<main> and push, WITHOUT touching repo_root's working tree, current branch or index: a detached worktree under the
    system temp dir is cut from origin/<main>, the merge commit is made there and pushed as HEAD:<main>, and the worktree is removed on every path."""
    import shutil
    import tempfile
    from app import _run_git, logger

    tmp = tempfile.mkdtemp(prefix="am-merge-")
    wt = os.path.join(tmp, "wt")
    try:
        _run_git(["worktree", "add", "--detach", wt, f"origin/{main_branch}"], repo_root)
        try:
            _run_git(["merge", "--no-ff", f"origin/{match['branch']}", "-m", f"Merge {match['title']} (via dashboard)"], wt)
        except RuntimeError as merge_err:
            subprocess.run(["git", "merge", "--abort"], cwd=wt, capture_output=True, timeout=15)
            raise _merge_conflict_error(match, main_branch, merge_err)
        _run_git(["push", "origin", f"HEAD:{main_branch}"], wt)
    finally:
        try:
            _run_git(["worktree", "remove", "--force", wt], repo_root)
        except RuntimeError as e:
            logger.warning("Non-fatal: could not remove the temp merge worktree %s: %s", wt, e)
        shutil.rmtree(tmp, ignore_errors=True)
        try:
            _run_git(["worktree", "prune"], repo_root)
        except RuntimeError:
            pass


def _execute_git_merge(context):
    """Step 2: the git merge under the shared apply lock -- fetch, checkout main, reset
    --hard, merge --no-ff, push, then a best-effort remote-branch delete.

    Raises MergeLockBusy if the apply lock is held (the endpoint answers 409) and
    RuntimeError on any merge/push failure (the endpoint answers 500). The lock is released
    in `finally` on every path."""
    from app import _acquire_apply_lock, _release_apply_lock

    try:
        lock_fd = _acquire_apply_lock()  # the one global apply lock: apply-task.sh flocks the same file for every project
    except RuntimeError as exc:
        raise MergeLockBusy(str(exc)) from exc
    try:
        return _run_merge_under_lock(context)
    finally:
        _release_apply_lock(lock_fd)


def _apply_lock_busy():
    """True when another process holds apply-task.lock right now. Same lock dir rule as _acquire_apply_lock; takes and drops the lock at once."""
    import fcntl
    override = os.environ.get("AGENT_MANAGER_LOCK_DIR", "")
    lock_dir = Path(override) if override else Path.home() / ".local" / "state" / "agent-manager" / "locks"
    lock_dir.mkdir(parents=True, exist_ok=True)
    fd = open(lock_dir / "apply-task.lock", "w")
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        fcntl.flock(fd, fcntl.LOCK_UN)
        return False
    except BlockingIOError:
        return True
    finally:
        fd.close()


def _run_merge_under_lock(context):
    """The merge body (fetch, snapshot, checkout/reset/merge/push, best-effort remote delete). The CALLER must hold the apply lock."""
    from app import _run_git, logger, queue_dir

    repo_root = context["repo_root"]
    match = context["match"]
    main_branch = context["main_branch"]
    branch = match["branch"]
    scope = context.get("scope")
    qdir = scope["qdir"] if scope else queue_dir()  # another project's merge records into THAT project's queue

    if True:
        from app import _ACTION_FETCH_REUSE_SECONDS, _ACTION_FETCH_TIMEOUT_SECONDS
        if time.time() - (context.get("fetchedAt") or 0) > _ACTION_FETCH_REUSE_SECONDS:  # the check just before this fetched already: do not pay for a second one under the lock
            _run_git(["fetch", "origin"], repo_root, timeout=_ACTION_FETCH_TIMEOUT_SECONDS)
        # Brain-dump #1740: what this merged branch held (commits + candidate headings + the verdict on its card), recorded with the merged row
        # below. No ref is pinned -- the commits land on the main branch. Best-effort: never stops the merge.
        snapshot = {}
        try:
            from branch_removals import snapshot_branch
            snapshot = snapshot_branch(_run_git, repo_root, main_branch, branch, None, qdir, keep_ref=False)
        except Exception as exc:  # noqa: BLE001
            logger.warning("Non-fatal: could not snapshot %r before merging it: %s", branch, exc)
        if scope:
            # Another project's merge never runs checkout or reset --hard in that project's own working tree (it may hold uncommitted work): it merges in a
            # throwaway worktree cut from origin/<main> and pushes that.
            _merge_in_temp_worktree(repo_root, main_branch, match)
        else:
            _run_git(["checkout", main_branch], repo_root)
            _run_git(["reset", "--hard", f"origin/{main_branch}"], repo_root)
            try:
                _run_git(["merge", "--no-ff", f"origin/{branch}", "-m", f"Merge {match['title']} (via dashboard)"], repo_root)
            except RuntimeError as merge_err:
                subprocess.run(["git", "merge", "--abort"], cwd=str(repo_root), capture_output=True, timeout=15)
                raise _merge_conflict_error(match, main_branch, merge_err)
            _run_git(["push", "origin", main_branch], repo_root)
        try:
            _run_git(["push", "origin", "--delete", branch], repo_root)
            from branch_removals import record_branch_removal
            record_branch_removal(qdir, branch, "merged", task_id=branch.removeprefix("agent/"),
                                  detail=f"merged into {main_branch} via the dashboard", actor="dashboard-merge",
                                  snapshot=snapshot or None)
        except RuntimeError as e:
            # Non-fatal -- the merge to main already succeeded and is the part that
            # matters; a leftover now-fully-merged remote branch is harmless clutter
            # (next list will filter it out via the ahead==0 check) rather than a real
            # failure worth reporting as one.
            logger.warning("Non-fatal: could not delete remote branch %r (repo: %s): %s", branch, repo_root, e)
    return {"merged": True, "branch": branch}


def _apply_post_merge_side_effects(context):
    """Step 3: drop the now-stale unmerged-branch list cache and fast-forward the
    dashboard's own checkout to the new main tip (see app.py's _sync_live_checkout for
    the safety rules around a dirty PACKAGE_ROOT). Returns the live-sync result."""
    from app import PACKAGE_ROOT, _invalidate_branch_cache, _sync_live_checkout

    scope = context.get("scope")
    if scope:
        import branch_projects
        branch_projects.after_action(scope)
        # The dashboard's OWN repo keeps its own path below (it may restart the dashboard). Another project's checkout is fast-forwarded too, when that is safe
        # (project_checkout_sync: on its main branch, nothing modified, nothing local-only), so merged plugin and worker code is the code that runs.
        if os.path.realpath(str(scope["repoPath"])) != os.path.realpath(str(PACKAGE_ROOT)):
            import project_checkout_sync
            from app import _run_git
            import branch_projects
            merged_real = os.path.realpath(str(scope["repoPath"]))
            # Every other registered checkout of this project (same origin is checked inside project_checkout_sync) is fast-forwarded too (2026-12-28).
            siblings = [{"path": p["repoRoot"]} for p in branch_projects.registered_projects(str(scope["repoPath"])) if p["repoRoot"] != merged_real]
            return project_checkout_sync.sync_project_checkout(scope["repoPath"], context["main_branch"], _run_git, siblings=siblings)
        return _sync_live_checkout(context["main_branch"])
    _invalidate_branch_cache(drop_branch=(context.get("match") or {}).get("branch"))
    return _sync_live_checkout(context["main_branch"])


def _emit_branch_merged(qdir, branch, task_id):
    """Announce a merge in the queue-events journal (ADR-0024). Best-effort and silent on failure: the merge already happened and must not be reported as failed
    because of the journal. AGENT_MANAGER_QUEUE_EVENTS=off makes the writer skip it."""
    try:
        from queue_events import append_event
        append_event(os.path.dirname(os.path.abspath(str(qdir))), {"type": "branch_merged", "branch": branch, "taskId": task_id})
    except Exception as exc:  # noqa: BLE001 -- never let the journal break a merge
        import logging
        logging.getLogger(__name__).warning("queue-events: branch_merged not journaled for %s: %s", branch, exc)


def _enqueue_released_dependents(qdir, task_id):
    """FF-11: task_id just merged, so every task in this project whose dependsOn is now fully merged becomes claimable: give each its dispatch entry
    (dispatch_enqueue.py starts scripts/dispatch-enqueue.js --dependents-of in the background). Never fails the merge."""
    try:
        from dispatch_enqueue import enqueue_dependents
        enqueue_dependents(task_id, Path(os.path.abspath(str(qdir))).parent)
    except Exception as exc:  # noqa: BLE001 -- the merge already happened
        import logging
        logging.getLogger(__name__).warning("dispatch enqueue of dependents of %s skipped: %s", task_id, exc)


def _guarded_post_merge_step(step, warnings, action):
    """Run one step that happens AFTER a merge landed on origin. A git timeout, a git failure or a write error is
    appended to `warnings` as a plain sentence and None is returned; it never propagates (the merge is done, a 500 would
    tell the owner it failed). Returns the step's own result otherwise."""
    from app import logger

    try:
        result = action()
    except subprocess.TimeoutExpired as exc:
        reason = f"Git did not answer in time while {step} (took longer than {exc.timeout:g} s; the machine is busy). The merge itself is on origin."
        logger.warning("Post-merge step timed out (non-fatal): %s", reason)
    except (RuntimeError, OSError) as exc:
        reason = f"Problem while {step}: {exc}. The merge itself is on origin."
        logger.warning("Post-merge step failed (non-fatal): %s", reason, exc_info=True)
    else:
        return result
    warnings.append(reason)
    return None


def _record_merge_in_task_file(branch, main_branch, qdir=None):
    """Step 4a: stamp mergedAt + a terminal `merged` history/disposition on the task's
    queue record, in whichever done/ location it sits. No-op without a queue dir or a
    record; re-raises OSError if the write-back fails (the merge itself already succeeded,
    but losing the record is a real, reportable failure)."""
    from app import logger, queue_dir, read_json_safe

    # `qdir` is another project's queue dir (a merge from that project's card); None = the active project's.
    # Stamp mergedAt on the task record once its branch is actually merged (2026-08-22,
    # Grimmethy: "some way to prioritize what order adhoc tasks get completed in. Those
    # with dependencies on new adhoc tasks are absolutely going to need to be done after
    # the dependency is completed") -- this is the real "is this dependency satisfied"
    # signal task-sources.js's nextAdhocTask() checks before letting a dependent task
    # claim. Reaching queue/done/ alone isn't enough: a task there is only pushed to its
    # OWN branch, not merged, and every adhoc draft's git worktree starts from
    # origin/<mainBranch>. Best-effort when no record exists (already archived, or this
    # merge came from some source other than the normal apply flow).
    qdir = qdir or queue_dir()
    if not qdir:
        return
    task_id = branch.removeprefix("agent/")
    for candidate in (qdir / "done" / f"{task_id}.json", qdir / "done" / "_archived_no_action" / f"{task_id}.json"):
        if candidate.is_file():
            data = read_json_safe(candidate)
            if data is not None:
                now_iso = datetime.now(timezone.utc).isoformat()
                data["mergedAt"] = now_iso
                # Close the task log with a terminal disposition event (see
                # src/task-disposition.js) -- `mergedAt` alone is a field the dependency
                # gate reads; an update audit reads the history, which used to stop at
                # `applied`.
                if data.get("terminalDisposition") != "merged":
                    hist = data.get("history")
                    if not isinstance(hist, list):
                        hist = data["history"] = []
                    hist.append({
                        "stage": "merged",
                        "at": now_iso,
                        "detail": f"merged into {main_branch} via the dashboard Unmerged Branches tab",
                    })
                    data["terminalDisposition"] = "merged"
                try:
                    candidate.write_text(json.dumps(data, indent=2), encoding="utf-8")
                except OSError as exc:
                    logger.error("Failed to persist merge-state for branch %r to %s: %s", branch, candidate, exc)
                    raise
                _emit_branch_merged(qdir, branch, task_id)    # announced only after the merge-state write succeeded
                _enqueue_released_dependents(qdir, task_id)   # FF-11: after mergedAt is on disk, so the dependency check sees it
            break


def _record_merge_in_task_log(repo_root, branch, main_branch, qdir=None):
    """Step 4b: close out the LOCAL task-logs/<id>.json snapshot (src/task-log-store.js),
    not just the queue/ working copy -- that file is gitignored and gets archived/pruned,
    while task-logs/<id>.json is a durable local snapshot that survives it, and this is the
    one moment (the task's branch just landed on main) its own log can record that fact.
    RE-EVALUATED 2026-09-15 (Grimmethy, .gitignore's own comment on task-logs/): this repo
    is public and the log retains a task's rawText/implementResponse/planResponse verbatim
    -- for a brain_dump-derived task that is the user's own free-typed note content, so this
    file is no longer committed/pushed, updated on disk only. Best-effort: a task not
    authored through apply-task.js (so it never got a task-logs/ entry) is a normal case.
    Skipped, like step 4a, when there is no queue dir."""
    from app import logger, queue_dir, read_json_safe

    if not (qdir or queue_dir()):
        return
    task_id = branch.removeprefix("agent/")
    task_log_path = repo_root / "task-logs" / f"{task_id}.json"
    if not task_log_path.is_file():
        return
    log_data = read_json_safe(task_log_path)
    if log_data is None or log_data.get("terminalDisposition") == "merged":
        return
    merge_iso = datetime.now(timezone.utc).isoformat()
    hist = log_data.get("history")
    if not isinstance(hist, list):
        hist = log_data["history"] = []
    hist.append({
        "stage": "merged",
        "at": merge_iso,
        "detail": f"merged into {main_branch} via the dashboard Unmerged Branches tab",
    })
    log_data["terminalDisposition"] = "merged"
    try:
        task_log_path.write_text(json.dumps(log_data, indent=2) + "\n", encoding="utf-8")
    except OSError as exc:
        logger.warning("Non-fatal: could not record merge disposition in task-logs/%s.json: %s", task_id, exc)


_NETWORK_GIT_ERROR_PHRASES = ("could not resolve host", "temporary failure in name resolution", "connection timed out", "connection refused")


def _is_network_git_error(exc):
    """True when a git failure's text names a network-level cause (DNS failure, timeout, refused connection). Pure: no git calls and no I/O, so any route's push step can reuse it."""
    text = str(exc).lower()
    return any(phrase in text for phrase in _NETWORK_GIT_ERROR_PHRASES)


def _git_busy_response(step, exc, changed):
    """A git command outlasted its limit because the host is busy: a retryable 503 that says what happened, never a bare 500. A timeout while checking changed nothing; one
    during the merge may have stopped anywhere, so that message sends the caller to the branch list before another try."""
    cmd = " ".join(exc.cmd[:3]) if isinstance(exc.cmd, (list, tuple)) else str(exc.cmd)
    after = "The merge may or may not have completed: look at the branch list before trying again." if changed else "Nothing was changed: try again in a minute."
    return jsonify({"succeeded": False, "retryable": True,
                    "reason": f"Git did not answer in time while {step} (`{cmd}` took longer than {exc.timeout:g} s; the machine is busy). {after}"}), 503


def _git_error_response(exc):
    """A git failure before anything was pushed: a retryable 503 when the network caused it, else a 500 with git's own text."""
    if _is_network_git_error(exc):
        return jsonify({"succeeded": False, "retryable": True, "reason": "network", "detail": str(exc)}), 503
    return jsonify({"succeeded": False, "reason": str(exc)}), 500


def _post_merge_steps(context, branch, repo_root, qdir):
    """(label, fn) of what every landed merge still needs, the one that ran in its request and the one that was queued: both run this list."""
    return (
        ("syncing the dashboard checkout", lambda: _apply_post_merge_side_effects(context)),
        ("stamping the task record", lambda: _record_merge_in_task_file(branch, context["main_branch"], qdir)),
        ("closing the task log", lambda: _record_merge_in_task_log(repo_root, branch, context["main_branch"], qdir)),
    )


def _queue_merge_behind_apply(context, branch, repo_root, qdir):
    """Busy apply lock: queue the merge; the worker blocks on the lock and runs it when the apply ends. 202 {status, merge_id}.

    2026-12-27: the queued merge left the task record without mergedAt (30 of 113 merges that day), so its dependents waited hours for the reconcile sweep."""
    import merge_queue
    from app import logger

    def _queued_merge():
        result = _run_merge_under_lock(context)  # the worker holds the lock
        for label, fn in _post_merge_steps(context, branch, repo_root, qdir):
            try:
                _guarded_post_merge_step(label, [], fn)
            except Exception:
                logger.warning("Non-fatal: %s failed for queued merge of %r", label, branch, exc_info=True)
        return result

    return jsonify({"status": "queued", "merge_id": merge_queue.enqueue(_queued_merge)}), 202


def _log_merge_timings(logger, branch, totalS, validateS, mergeS, liveSyncS, stampS, taskLogS, pluginsBehindS, pluginsChecked):
    try:
        logger.info(
            f"merge timings branch={branch} total={totalS} "
            f"validate={validateS} merge={mergeS} "
            f"liveSync={liveSyncS} stamp={stampS} "
            f"taskLog={taskLogS} plugins={pluginsBehindS}({pluginsChecked})"
        )
    except Exception:
        pass


# Files a reviewer process loads when it starts (its bash daemon sources them). A merge that changes any of these needs the reviewer restarted
# before the change takes effect, so the merge answer names 'reviewer' in restartNeeded. The scripts/lib/*.sh files are not listed: none of the four is sourced from there.
REVIEWER_LOADED_PATHS = {
    "scripts/review-runner.sh",
    "scripts/agent-manager-common.sh",
    "scripts/orc-common.sh",
    "scripts/wake-common.sh",
}


def _branch_changed_paths(repo_root, branch, main_branch):
    """Paths the branch changes against main, as the merge will see them (both origin refs). Raises RuntimeError when git fails."""
    from app import _run_git
    out = _run_git(["diff", "--name-only", f"origin/{main_branch}...origin/{branch}"], repo_root)
    return [p for p in out.splitlines() if p.strip()]


def _reviewer_touched_by_merge(repo_root, branch, main_branch, logger):
    """True when the merge changes a file in REVIEWER_LOADED_PATHS. A failure to read the changed paths is logged and reads as not touched: the merge answer is still returned."""
    try:
        changed = _branch_changed_paths(repo_root, branch, main_branch)
    except Exception:
        logger.warning("Non-fatal: could not read the changed paths of %r, so the reviewer restart check is skipped", branch, exc_info=True)
        return False
    return any(p in REVIEWER_LOADED_PATHS for p in changed)


def _plugins_behind_after_merge(logger):
    """(restart_needed names, seconds taken, plugins checked) -- best-effort, mirrors routes/plugins.py's behind_checkout loop."""
    restart_needed, seconds, checked = [], 0.0, 0
    try:
        t0 = time.monotonic()
        from app import _read_plugins_manifest
        import plugin_process_manager
        pm = plugin_process_manager.PluginProcessManager()
        for p in _read_plugins_manifest():
            if p.get("slot") or p.get("processName"):
                checked += 1
                behind_info = pm.behind_checkout(p)
                p["restartNeeded"] = bool(behind_info.get("behind"))
                if behind_info.get("behind"):
                    restart_needed.append(p.get("name") or p.get("slot") or str(p))
        seconds = round(time.monotonic() - t0, 1)
    except Exception:
        logger.warning("Non-fatal: could not check plugin behind-status after merge", exc_info=True)
    return restart_needed, seconds, checked


@pipeline_1_more_bp.route("/api/git/merge-status/<merge_id>")
def api_git_merge_status(merge_id):
    import merge_queue
    record = merge_queue.get_status(merge_id)
    if record is None:
        return jsonify({"error": f"unknown merge_id {merge_id}"}), 404
    return jsonify(record)


@pipeline_1_more_bp.route("/api/git/branches/<path:branch>/merge", methods=["POST"])
@reload_hold.held_until_sent
def api_git_merge_branch(branch):
    from app import get_active_repo_root, logger
    repo_root = get_active_repo_root()
    if not repo_root:
        abort(404, description="no active project -- AGENT_MANAGER_REPO_ROOT is not resolvable")
    repo_root = Path(repo_root)
    body = request.get_json(silent=True) or {}
    force = bool(body.get("force"))
    # Optional project (the card's repoRoot): act on THAT project. Absent = the active project, exactly as before; unknown = 404, never a fallback.
    import branch_projects
    try:
        scope = branch_projects.resolve_scope(request.args.get("project") or body.get("project"), str(repo_root))
    except LookupError as e:
        abort(404, description=str(e))
    if scope:
        repo_root = scope["repoPath"]

    _t_start = time.monotonic()
    try:
        _t_validate = time.monotonic()
        context = _validate_and_authorize_merge(repo_root, branch, force, scope)
        validateS = round(time.monotonic() - _t_validate, 1)
    except LookupError as e:
        abort(404, description=str(e))
    except PermissionError as e:
        return jsonify({"succeeded": False, "reason": str(e)}), 409
    except subprocess.TimeoutExpired as e:
        return _git_busy_response("checking the branch", e, changed=False)
    except RuntimeError as e:  # the fetch failed: nothing was checked, so nothing is merged
        return _git_error_response(e)

    if _apply_lock_busy():
        return _queue_merge_behind_apply(context, branch, repo_root, scope["qdir"] if scope else None)

    # Read before the merge runs: the branch's changed paths decide whether the reviewer must restart (see REVIEWER_LOADED_PATHS).
    reviewer_touched = _reviewer_touched_by_merge(repo_root, branch, context["main_branch"], logger)

    try:
        _t_merge = time.monotonic()
        _execute_git_merge(context)
        mergeS = round(time.monotonic() - _t_merge, 1)
    except MergeLockBusy:
        return jsonify({"succeeded": False, "reason": "the pipeline is mid-apply, try again in a few seconds"}), 409
    except subprocess.TimeoutExpired as e:
        return _git_busy_response("merging the branch", e, changed=True)
    except RuntimeError as e:
        return _git_error_response(e)

    # The merge is already on origin here, so nothing below may turn the response into a failure: each step is guarded on its own, a
    # failure becomes a warning, and the later steps still run (the task record must be stamped even when the live-checkout sync was too slow).
    warnings = []
    qdir = scope["qdir"] if scope else None
    steps = _post_merge_steps(context, branch, repo_root, qdir)
    results, secs = [], []
    for label, fn in steps:
        try:
            _t0 = time.monotonic()
            results.append(_guarded_post_merge_step(label, warnings, fn))
            secs.append(round(time.monotonic() - _t0, 1))
        except Exception:
            results.append(None)
            secs.append(0.0)
    live_sync = results[0]
    liveSyncS, stampS, taskLogS = secs
    if live_sync is None:
        live_sync = {"synced": False, "reason": warnings[-1]}

    # Check which plugins are behind after merge (if the merged repo is a plugin's repo).
    # Mirrors the pattern in routes/plugins.py: iterate manifest, call behind_checkout,
    # set restartNeeded field on each plugin entry.
    restart_needed, pluginsBehindS, pluginsChecked = _plugins_behind_after_merge(logger)

    restart_available = list(restart_needed)  # the UI offers the same Restart button for these
    if reviewer_touched:
        # The reviewer is not a plugin and has no Restart button here: it is named in restartNeeded only.
        restart_needed.append("reviewer")
    totalS = round(time.monotonic() - _t_start, 1)

    _log_merge_timings(logger, branch, totalS, validateS, mergeS, liveSyncS, stampS, taskLogS, pluginsBehindS, pluginsChecked)

    return jsonify({
        "succeeded": True,
        "branch": branch,
        "mainBranch": context["main_branch"],
        "liveSync": live_sync,
        "warnings": warnings,
        "restartNeeded": restart_needed,
        "restartAvailable": restart_available,
        "timings": {
            "validateS": validateS,
            "mergeS": mergeS,
            "liveSyncS": liveSyncS,
            "stampS": stampS,
            "taskLogS": taskLogS,
            "pluginsBehindS": pluginsBehindS,
            "pluginsChecked": pluginsChecked,
            "totalS": totalS,
        },
    })


@pipeline_1_more_bp.route("/api/git/branches/<path:branch>/discard", methods=["POST"])
def api_git_discard_branch(branch):
    """The Unmerged Branches tab's other action (2026-09-08, Grimmethy: "If we aren't
    merging it we definitely need to archive it. It's still visible in my unmerged
    branches tab... leaves us open to accidentally opening it back up in the future.") --
    root-caused live via change-review-fix-ac-1: list_unmerged_branches is a pure git scan
    (refs/remotes/origin/agent/* with ahead>0 vs. main), with zero awareness of task
    disposition -- archiving a task record alone (api_task_archive) never removes its
    branch from this list. This is the other half api_git_merge_branch's own delete-on-
    success step never covers: a branch you've decided NOT to merge, which needs its
    remote ref actually deleted plus its task archived, not just hidden.

    Mirrors api_git_merge_branch for the parts that overlap (the same-list re-validation
    gate, the apply-lock, the two-location task lookup) minus the merge/checkout/push-to-
    main steps this doesn't need."""
    from app import _acquire_apply_lock, _release_apply_lock, get_active_repo_root, list_unmerged_branches
    repo_root = get_active_repo_root()
    if not repo_root:
        abort(404, description="no active project -- AGENT_MANAGER_REPO_ROOT is not resolvable")
    repo_root = Path(repo_root)

    # Optional project (the card's repoRoot): act on THAT project's repo, queue and remote. Absent = the active project, exactly as before; unknown = 404.
    import branch_projects
    body_in = request.get_json(silent=True)
    body_in = body_in if isinstance(body_in, dict) else {}
    try:
        scope = branch_projects.resolve_scope(request.args.get("project") or body_in.get("project"), str(repo_root))
    except LookupError as e:
        abort(404, description=str(e))
    if scope:
        repo_root = scope["repoPath"]

    # Same "only act on what we ourselves already offered" gate api_git_merge_branch/
    # api_task_archive/api_task_requeue all already use (another project: ITS list, recomputed now).
    branches = branch_projects.refresh_branches(scope) if scope else list_unmerged_branches(force=True)
    match = next((b for b in branches if b["branch"] == branch), None) or stale_branch_lookup.find_hidden_stale_branch(branch, repo_root)
    if not match:
        abort(404, description=f"'{branch}' is not a currently-listed, pushed-but-unmerged agent/* branch")

    try:
        lock_fd = _acquire_apply_lock()
    except RuntimeError:
        abort(409, description="the pipeline is mid-apply right now -- try again in a few seconds")

    # The effect itself lives in branch_discard.discard_branch, shared with the Discard-all batch route below.
    from branch_discard import discard_branch
    try:
        payload = discard_branch(branch, match, repo_root, scope, reason=body_in.get("reason"))
    except RuntimeError as e:
        return jsonify({"succeeded": False, "reason": str(e)}), 500
    finally:
        _release_apply_lock(lock_fd)
    return jsonify(payload)


@pipeline_1_more_bp.route("/api/git/branches/discard-batch", methods=["POST"])
def api_git_discard_batch():
    """Discard every listed branch whose CURRENT verdict is discard (the Unmerged Branches tab's "Discard all" button, owner request 2026-10-31).

    Body: {"branches": [{"branch", "project", "sha"}], "includeTriage": false}. Each item repeats the single route's effects by calling the same helper
    (branch_discard.discard_branch) and is refused unless the verdict the owner saw still stands (see branch_discard.refusal). One apply lock for the whole
    batch: busy -> 409 and nothing deleted. Per-item results; one failure does not stop the rest."""
    from branch_discard import discard_batch
    body = request.get_json(silent=True)
    body = body if isinstance(body, dict) else {}
    status, payload = discard_batch(body.get("branches"), include_triage=bool(body.get("includeTriage")))
    return jsonify(payload), status
