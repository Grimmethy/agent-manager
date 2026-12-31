from flask import Blueprint, abort, jsonify, request

import main_push_gate

# Records a verdict for an Unmerged Branches card (see branch_verdicts.py for the store and why). This
# endpoint only RECORDS -- it never merges or discards. app.py imports this module to register the blueprint,
# so app.py's helpers are imported lazily inside the view (same circular-import rule as routes/pipeline_1_more.py).

branch_verdicts_bp = main_push_gate.attach(Blueprint("branch-verdicts-bp", __name__))  # attach: the main-push gate runs before the merge routes


@branch_verdicts_bp.route("/api/git/branches/<path:branch>/verdict", methods=["POST"])
def api_git_record_branch_verdict(branch):
    from app import _invalidate_branch_cache, _run_git, get_active_repo_root, get_hub_data_provider, list_unmerged_branches, queue_dir
    import branch_verdicts as bv

    repo_root = get_active_repo_root()
    if not repo_root:
        abort(404, description="no active project -- AGENT_MANAGER_REPO_ROOT is not resolvable")
    qdir = queue_dir()
    if not qdir:
        abort(404, description="no pipeline queue directory resolvable")

    # Optional project (the card's repoRoot, query string or body): record for THAT project's branch, in its own queue. Absent = the active project, as
    # before; a given-but-unknown project is a 404, never a fallback to the active one.
    import branch_projects
    pre = request.get_json(silent=True)
    try:
        scope = branch_projects.resolve_scope(request.args.get("project") or (pre.get("project") if isinstance(pre, dict) else None), str(repo_root))
    except LookupError as e:
        abort(404, description=str(e))
    if scope:
        from pathlib import Path
        qdir, repo_root = scope["qdir"], Path(scope["repoPath"])

    # Parse and validate the body BEFORE the unlisted-branch check so the pending path has real values
    # and bogus bodies get the normal 400 instead of an UnboundLocalError.
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return jsonify({"succeeded": False, "reason": "body must be a JSON object"}), 400
    verdict, reasons, source = body.get("verdict"), body.get("reasons") or [], body.get("source", "manual")
    err = bv.validate_verdict_body(verdict, reasons, source)
    if err:
        return jsonify({"succeeded": False, "reason": err}), 400

    # Only branches this process itself lists are accepted -- same gate as the merge/discard endpoints (another project: its cached list).
    parked_now = None  # the parked record of this branch, read only on the unlisted path below; a listed branch never removes a parked copy
    listed_head = None  # the listed head a claimed sha did not match
    if scope:
        real, match = branch_projects.find_or_refresh_other_project_branch(scope, branch)
    else:
        # Serve the last good list at once (stale_ok): no request-time rebuild of the branch list here.
        match = next((b for b in list_unmerged_branches(stale_ok=True) if b["branch"] == branch), None)
        # A claimed sha that is not the listed head: the list may be older than a fresh push, so drop the match and let the pending path below
        # answer from origin's real head (409 for a sha that is not that head, parked with the new head otherwise). Equal, or none claimed: no git call.
        claimed = body.get("sha")
        if match and claimed and claimed != match.get("headSha"):
            listed_head = match.get("headSha")
            match = None
    if not match:
        # Check if the branch exists on origin (held hub branch or listing hasn't caught up yet)
        try:
            _run_git(["rev-parse", "--verify", f"origin/{branch}"], repo_root)
            # Branch exists on origin, store as pending
            import branch_verdicts_pending as bvp
            head_sha = _run_git(["rev-parse", f"origin/{branch}"], repo_root).strip()
            claimed = body.get("sha")
            if claimed and claimed != head_sha:
                return jsonify({"succeeded": False, "reason": "verdict is for an older commit; the branch head has moved", "headSha": head_sha}), 409
            replaces = {"replaces_time": body.get("replaces_time"), "supersede_reason": body.get("supersede_reason")}
            try:
                bv.check_supersede(qdir, branch, head_sha, verdict, source, **replaces)
                parked_now = bvp.parked_for_supersede(qdir, branch)
            except bv.VerdictStoreCorruptError as e:
                return jsonify({"succeeded": False, "reason": str(e)}), 500
            except bv.VerdictSupersedeRefused as e:
                return jsonify({"succeeded": False, "reason": str(e), "headSha": head_sha, "current": e.current_view()}), 409
            # An automatic verdict does not replace a person's parked verdict for the same commit.
            if (source not in bv.HUMAN_SOURCES and parked_now and parked_now.get("headSha") == head_sha
                    and parked_now.get("source") in bv.HUMAN_SOURCES):
                return jsonify({"succeeded": False, "reason": "a person's parked verdict stands for this commit; an automatic verdict does not replace it", "headSha": head_sha}), 409
            # A verdict already saved for this head is read by the merge gate at once: a person's verdict other than merge must be saved over it, not parked.
            saved = (bv.load_verdicts(qdir).get(branch) or {}).get(head_sha)
            if (claimed and claimed == head_sha) or (saved and verdict != "merge" and source in bv.HUMAN_SOURCES):
                # Save through the shared path below, with the same refusals as a listed branch.
                match = {"branch": branch, "headSha": head_sha, "mainBranch": "master", "taskId": None, "hub": None}
            else:
                try:
                    bvp.store_pending_verdict(qdir, branch, head_sha, verdict, reasons, source, **replaces,
                                              _scan_status=branch_projects.scan_status(), _project=scope.get("label") if scope else None)
                except OSError as e:
                    # A write failure is not a listing refusal: report the real cause, not the 404 below.
                    return jsonify({"succeeded": False, "reason": f"could not write the pending verdict for '{branch}': {e}"}), 500
                return jsonify({"succeeded": True, "recorded": False, "pending": True, "headSha": head_sha,
                                "reason": "branch is on origin but not yet listed after refresh; verdict parked until it appears"}), 200
        except (RuntimeError, OSError):
            if listed_head:
                # Listed, but origin did not answer: the claimed sha is still not the known head.
                return jsonify({"succeeded": False, "reason": "verdict is for an older commit; the branch head has moved", "headSha": listed_head}), 409
            # Branch doesn't exist on origin, 404 as before
            abort(404, description=f"'{branch}' is not a currently-listed, pushed-but-unmerged agent/* branch")

    # A stale cached card can only make this a spurious 409 (re-verify) or bind the verdict to the older commit the caller named, which then reads back stale -- never a wrong
    # verdict for a commit nobody checked, so the cached headSha (with the rev-parse fallback) is kept.
    head_sha = match.get("headSha") or _run_git(["rev-parse", f"origin/{branch}"], repo_root).strip()
    claimed = body.get("sha")
    if claimed and claimed != head_sha:
        return jsonify({"succeeded": False, "reason": "verdict is for an older commit; the branch head has moved", "headSha": head_sha}), 409

    # An automatic verdict does not replace a person's parked verdict for the same commit on a listed branch either. A person's own verdict does not read the parked file here.
    if source not in bv.HUMAN_SOURCES:
        import branch_verdicts_pending as bvp
        try:
            parked_listed = bvp.parked_for_supersede(qdir, branch)
        except bv.VerdictStoreCorruptError as e:
            return jsonify({"succeeded": False, "reason": str(e)}), 500
        if parked_listed and parked_listed.get("headSha") == head_sha and parked_listed.get("source") in bv.HUMAN_SOURCES:
            return jsonify({"succeeded": False, "reason": "a person's parked verdict stands for this commit; an automatic verdict does not replace it", "headSha": head_sha}), 409

    prior = (bv.load_verdicts(qdir).get(branch) or {}).get(head_sha)
    try:
        record, written = bv.record_verdict(qdir, branch, head_sha, verdict, reasons, source,
                                            replaces_time=body.get("replaces_time"), supersede_reason=body.get("supersede_reason"))
    except bv.VerdictStoreCorruptError as e:
        # Store cannot be parsed -> leave it byte-identical, answer 500 with the reason.
        return jsonify({"succeeded": False, "reason": str(e)}), 500
    except bv.VerdictSupersedeRefused as e:
        return jsonify({"succeeded": False, "reason": str(e), "headSha": head_sha, "current": e.current_view()}), 409
    except OSError as e:
        return jsonify({"succeeded": False, "reason": f"could not record the verdict for '{branch}': {e}"}), 500
    except ValueError as e:
        return jsonify({"succeeded": False, "reason": str(e)}), 400
    if written:
        task_ids, hub_id = bv.resolve_owner(repo_root, match.get("mainBranch") or "master", branch, _run_git, qdir,
                                            get_hub_data_provider().hub_for_branch, match.get("taskId"))
        bv.write_task_log(qdir, task_ids, hub_id or (match.get("hub") or {}).get("id"), branch, record["verdict"], bv.history_reasons(record["reasons"], record["verdict"], prior, body.get("supersede_reason")), source, head_sha)
    # Drop the parked copy only when this save answered it: parked_now is set only on the unlisted path, and the copy on disk must still be the one read.
    if parked_now and parked_now.get("headSha") == head_sha:
        import branch_verdicts_pending as bvp
        if bvp.get_pending_verdict(qdir, branch) == parked_now:
            bvp.remove_pending_verdict(qdir, branch)
    # Every project's verdict patches its cached row in place (the home project's list is app's own cache, another project's is branch_projects'). A refused patch
    # is logged and the verdict stays recorded; only an exception drops the cards so the next list recomputes them.
    try:
        err = branch_projects.patch_verdict_cache(scope, branch, record["verdict"], record["reasons"], head_sha, record)
        if err:
            import logging
            logging.getLogger("branch-verdicts").warning(f"Failed to patch verdict cache for {branch}: {err}")
    except Exception as e:  # noqa: BLE001 -- the verdict is recorded; the cards are dropped so the next list rebuilds them
        import logging
        logging.getLogger("branch-verdicts").warning(f"Patch of verdict cache raised for {branch}: {type(e).__name__}: {e}")
        _invalidate_branch_cache(refetch=False)
    view = dict(bv.get_verdict(qdir, branch, head_sha))
    view.pop("pending", None)  # a recorded response must not carry a pending key; the verdict view's flag is not part of this contract
    return jsonify({**view, "succeeded": True, "recorded": True, "written": written, "headSha": head_sha})


@branch_verdicts_bp.route("/api/git/branches/verdicts", methods=["POST"])
def api_git_record_branch_verdicts_batch():
    """Batch verdict endpoint: record multiple verdicts in one request.

    Takes {"verdicts": [{"branch": ..., "project": ..., "sha": ..., "verdict": ..., "reasons": [...], "source": ...}, ...]}.
    Each item is validated and processed independently; one bad item does not fail the batch.
    Returns {"results": [{"branch": ..., "succeeded": ..., "reason": ...}, ...]}.
    """
    import branch_projects
    import branch_verdicts as bv
    from app import _invalidate_branch_cache, _run_git, get_active_repo_root, get_hub_data_provider, list_unmerged_branches, queue_dir

    repo_root = get_active_repo_root()
    if not repo_root:
        abort(404, description="no active project -- AGENT_MANAGER_REPO_ROOT is not resolvable")
    qdir = queue_dir()
    if not qdir:
        abort(404, description="no pipeline queue directory resolvable")

    body = request.get_json(silent=True)
    if not isinstance(body, dict) or "verdicts" not in body or not isinstance(body["verdicts"], list):
        return jsonify({"succeeded": False, "reason": "body must be a JSON object with a 'verdicts' array"}), 400

    items = body["verdicts"]
    if not items:
        return jsonify({"results": []}), 200

    results = []
    listed = None  # the last good list, read at most once per request
    touched_active = False  # an ACTIVE-project verdict was recorded or stored as pending: its cached cards must be dropped once, after the loop
    for item in items:
        if not isinstance(item, dict):
            results.append({"branch": None, "succeeded": False, "reason": "item must be a JSON object"})
            continue

        branch = item.get("branch")
        if not branch:
            results.append({"branch": None, "succeeded": False, "reason": "missing 'branch'"})
            continue

        verdict = item.get("verdict")
        reasons = item.get("reasons") or []
        source = item.get("source", "manual")
        claimed_sha = item.get("sha")
        item_project = item.get("project")

        # Resolve scope for this item
        try:
            scope = branch_projects.resolve_scope(item_project or request.args.get("project"), str(repo_root))
        except LookupError as e:
            results.append({"branch": branch, "succeeded": False, "reason": str(e)})
            continue

        item_qdir = qdir
        item_repo_root = repo_root
        if scope:
            from pathlib import Path
            item_qdir, item_repo_root = scope["qdir"], Path(scope["repoRoot"])

        # Validate the verdict body
        err = bv.validate_verdict_body(verdict, reasons, source)
        if err:
            results.append({"branch": branch, "succeeded": False, "reason": err})
            continue

        # Check if the branch exists in the cached list
        parked_now = None  # set only on the unlisted direct save below
        listed_head = None  # the listed head a claimed sha did not match
        if scope:
            real, match = branch_projects.find_or_refresh_other_project_branch(scope, branch)
        else:
            # The last good list, read once per request (as in the single route above): a merge drops the list, and rebuilding it here made one save wait for minutes.
            if listed is None:
                listed = list_unmerged_branches(stale_ok=True)
            match = next((b for b in listed if b["branch"] == branch), None)
            if match and claimed_sha and claimed_sha != match.get("headSha"):
                listed_head = match.get("headSha")
                match = None  # the list may be older than a fresh push: the pending path below answers from origin's real head

        if not match:
            # Check if the branch exists on origin
            try:
                _run_git(["rev-parse", "--verify", f"origin/{branch}"], item_repo_root)
                import branch_verdicts_pending as bvp
                head_sha = _run_git(["rev-parse", f"origin/{branch}"], item_repo_root).strip()
                if claimed_sha and claimed_sha != head_sha:
                    results.append({"branch": branch, "succeeded": False, "reason": "verdict is for an older commit; the branch head has moved", "headSha": head_sha})
                    continue
                replaces = {"replaces_time": item.get("replaces_time"), "supersede_reason": item.get("supersede_reason")}
                try:
                    bv.check_supersede(item_qdir, branch, head_sha, verdict, source, **replaces)
                    parked = bvp.parked_for_supersede(item_qdir, branch)
                except bv.VerdictStoreCorruptError as e:
                    results.append({"branch": branch, "succeeded": False, "reason": str(e), "status": 500})
                    continue
                except bv.VerdictSupersedeRefused as e:
                    results.append({"branch": branch, "succeeded": False, "reason": str(e), "headSha": head_sha, "current": e.current_view()})
                    continue
                # Same rule as the single route: an automatic verdict does not replace a person's parked verdict for the same commit.
                if (source not in bv.HUMAN_SOURCES and parked and parked.get("headSha") == head_sha
                        and parked.get("source") in bv.HUMAN_SOURCES):
                    results.append({"branch": branch, "succeeded": False, "reason": "a person's parked verdict stands for this commit; an automatic verdict does not replace it", "headSha": head_sha})
                    continue
                saved = (bv.load_verdicts(item_qdir).get(branch) or {}).get(head_sha)
                if saved and verdict != "merge" and source in bv.HUMAN_SOURCES:
                    # Same rule as the single route: a person's verdict is saved over a saved one at once.
                    parked_now = bvp.get_pending_verdict(item_qdir, branch)
                    match = {"branch": branch, "headSha": head_sha, "mainBranch": "master", "taskId": None, "hub": None}
                else:
                    try:
                        bvp.store_pending_verdict(item_qdir, branch, head_sha, verdict, reasons, source, **replaces,
                                                  _scan_status=branch_projects.scan_status(), _project=scope.get("label") if scope else None)
                    except OSError as e:
                        # A write failure is not a listing refusal: report the real cause, not the 404 text below.
                        results.append({"branch": branch, "succeeded": False, "reason": f"could not write the pending verdict for '{branch}': {e}", "status": 500})
                        continue
                    touched_active = touched_active or not scope
                    results.append({"branch": branch, "succeeded": True, "pending": True, "headSha": head_sha})
                    continue
            except (RuntimeError, OSError):
                if listed_head:
                    results.append({"branch": branch, "succeeded": False, "reason": "verdict is for an older commit; the branch head has moved", "headSha": listed_head})
                    continue
                results.append({"branch": branch, "succeeded": False, "reason": f"'{branch}' is not a currently-listed, pushed-but-unmerged agent/* branch"})
                continue

        # Branch found in cached list
        head_sha = match.get("headSha") or _run_git(["rev-parse", f"origin/{branch}"], item_repo_root).strip()
        if claimed_sha and claimed_sha != head_sha:
            results.append({"branch": branch, "succeeded": False, "reason": "verdict is for an older commit; the branch head has moved", "headSha": head_sha})
            continue

        # A person's parked verdict for the same commit is not replaced by an automatic one. A person's own verdict does not read the parked file here.
        import branch_verdicts_pending as bvp
        try:
            parked_listed = None if source in bv.HUMAN_SOURCES else bvp.parked_for_supersede(item_qdir, branch)
        except bv.VerdictStoreCorruptError as e:
            results.append({"branch": branch, "succeeded": False, "reason": str(e), "status": 500})
            continue
        if (parked_listed and parked_listed.get("headSha") == head_sha
                and parked_listed.get("source") in bv.HUMAN_SOURCES):
            results.append({"branch": branch, "succeeded": False, "reason": "a person's parked verdict stands for this commit; an automatic verdict does not replace it", "headSha": head_sha})
            continue

        # Record the verdict
        prior = (bv.load_verdicts(item_qdir).get(branch) or {}).get(head_sha)
        try:
            record, written = bv.record_verdict(item_qdir, branch, head_sha, verdict, reasons, source,
                                                replaces_time=item.get("replaces_time"), supersede_reason=item.get("supersede_reason"))
        except bv.VerdictStoreCorruptError as e:
            results.append({"branch": branch, "succeeded": False, "reason": str(e), "status": 500})
            continue
        except bv.VerdictSupersedeRefused as e:
            results.append({"branch": branch, "succeeded": False, "reason": str(e), "headSha": head_sha, "current": e.current_view()})
            continue
        except OSError as e:
            results.append({"branch": branch, "succeeded": False, "reason": f"could not record the verdict for '{branch}': {e}", "status": 500})
            continue
        except ValueError as e:
            results.append({"branch": branch, "succeeded": False, "reason": str(e)})
            continue
        if written:
            task_ids, hub_id = bv.resolve_owner(item_repo_root, match.get("mainBranch") or "master", branch, _run_git, item_qdir,
                                                get_hub_data_provider().hub_for_branch, match.get("taskId"))
            bv.write_task_log(item_qdir, task_ids, hub_id or (match.get("hub") or {}).get("id"), branch, record["verdict"], bv.history_reasons(record["reasons"], record["verdict"], prior, item.get("supersede_reason")), source, head_sha)

        if parked_now and parked_now.get("headSha") == head_sha:
            if bvp.get_pending_verdict(item_qdir, branch) == parked_now:
                bvp.remove_pending_verdict(item_qdir, branch)

        # Patch the cache for non-active projects
        if scope:
            cache_err = branch_projects.patch_verdict_cache(scope, branch, record["verdict"], record["reasons"], head_sha, record)
            if cache_err:
                import logging
                logging.getLogger("branch-verdicts").warning(f"Failed to patch verdict cache for {branch}: {cache_err}")

        touched_active = touched_active or (written and not scope)
        results.append({"branch": branch, "succeeded": True, "written": written, "headSha": head_sha})

    if touched_active:
        # Same as the single-verdict route: a verdict moves no remote ref, so drop the cached cards (they carry the verdict) but skip the fetch.
        _invalidate_branch_cache(refetch=False)
    return jsonify({"results": results}), 200
