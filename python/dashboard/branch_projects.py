"""Unmerged branches of EVERY registered project, not only the active one (Unmerged Branches tab, `?projects=all`).

The active project keeps its own cache in app.py (fresh, stale-while-revalidate). Every other project is listed here, one cache entry per repo root, refreshed by ONE
background thread that walks the stale projects one after another: a project's list costs a `git fetch` plus per-branch git work (seconds to tens of seconds), so
computing 20 of them inside a request would blow the tab's 30 s timeout. A request therefore never waits: it returns what is cached and names the projects that have no
list yet in `pending`.

Read-only by design: these branches are LISTED and labelled with their project; merge/discard stay with the active project (their endpoints, apply lock and live sync are
all active-project scoped). The one write is the same one the active project makes: deterministic verdicts into that project's own queue/branch-verdicts.json.

Standalone like branch_verdicts.py: app.py imports the route modules, so everything from app.py is imported lazily inside functions.
"""
import os
import sys
import threading
import time

_lock = threading.Lock()
_state = {"cache": {}, "thread": None}  # cache: real repo root -> {"at": epoch, "branches": [...], "error": str|None}
_queue = []  # project dicts waiting for a scan, front = next (guarded by _lock)
_current = {"root": None}  # real repo root the scan thread is working on right now (guarded by _lock)
_requested = {}  # real repo root -> how many scan_one_now asks were made (guarded by _lock)
_served = {}  # real repo root -> the _requested count the last finished scan started with (guarded by _lock)
_scan_done = threading.Condition(_lock)  # notified whenever a scan result is stored in _served

# Per-project scan timeout: a single project's git fetch + per-branch work must finish within this window
# or the project is marked errored and the queue keeps moving. Default 30 s (enough for a healthy repo on
# a slow disk, short enough to not stall the whole tab). Env override for CI / test environments.
BRANCH_SCAN_TIMEOUT_S = int(os.environ.get("BRANCH_SCAN_TIMEOUT_S", "30"))


def _ttl_seconds():
    """How long another project's branch list is served before the background thread refetches it. Default 1800 s (was 300): with ~20 registered repos the old value meant
    a `git fetch` about every 15 s on the shared disk (ADR-0024 measurement, 2026-11-03). Merge/discard in the active project invalidate its own cache separately."""
    try:
        return max(30.0, float(os.environ.get("AGENT_MANAGER_BRANCH_OTHER_PROJECTS_TTL_SECONDS", "1800")))
    except ValueError:
        return 1800.0


def registered_projects(active_root):
    """Every registered project that is its own git repo, one per real repo root (projects.json lists some repos twice under two mount paths and some as a subfolder
    of another), active one flagged. A project the registry lacks but that is active still appears."""
    from app import read_project_registry
    entries = list(read_project_registry())
    active_real = os.path.realpath(active_root) if active_root else None
    if active_real and not any(os.path.realpath(e.get("repoRoot") or "") == active_real for e in entries):
        entries.append({"repoRoot": active_real, "label": os.path.basename(active_real)})
    seen, out = set(), []
    for e in entries:
        root = e.get("repoRoot")
        if not root:
            continue
        real = os.path.realpath(root)
        if real in seen or not os.path.exists(os.path.join(real, ".git")):
            continue
        seen.add(real)
        out.append({
            "label": e.get("label") or os.path.basename(real),
            "repoRoot": real,
            "pipelineDir": e.get("pipelineDir") or real,
            "active": real == active_real,
        })
    return out


def project_tag(project):
    return {"label": project["label"], "repoRoot": project["repoRoot"], "active": bool(project["active"])}


def expire_all():
    """Mark every other project's cached list stale (its `at` back to 0, the last good list kept) so the next request starts ONE background refresh at once instead of
    waiting for the TTL. Used when something announced that branches changed."""
    with _lock:
        for entry in _state["cache"].values():
            entry["at"] = 0.0


def expire(project_root):
    """Mark one project's cached list stale (its `at` back to 0, the last good list kept) so the next request starts a background refresh for that project only.

    Leaves every other project's entry and the TTL untouched. The project_root is the real repo root the cache is keyed by; if the project has no entry yet
    the call is a no-op (nothing to refresh)."""
    with _lock:
        entry = _state["cache"].get(project_root)
        if entry is not None:
            entry["at"] = 0.0


def _enqueue_locked(projects, front_root=None):
    """Append each project not already queued or being scanned; move front_root to the front if it is queued. Caller holds _lock."""
    for p in projects:
        if p["repoRoot"] == _current["root"] or any(q["repoRoot"] == p["repoRoot"] for q in _queue):
            continue
        _queue.append(p)
    if front_root:
        for i, q in enumerate(_queue):
            if q["repoRoot"] == front_root:
                _queue.insert(0, _queue.pop(i))
                break


def _ensure_thread_locked():
    """Start the one drain thread if none is running and there is work. Caller holds _lock."""
    if _state["thread"] is None and _queue:
        t = threading.Thread(target=_refresh_stale, name="branch-projects-refresh", daemon=True)
        _state["thread"] = t
        t.start()


def _pop_next():
    """Under one lock hold: the next queued project (now marked as the one being scanned), or None after clearing the thread slot when the queue is empty."""
    with _lock:
        if not _queue:
            _state["thread"] = None
            _current["root"] = None
            return None
        p = _queue.pop(0)
        _current["root"] = p["repoRoot"]
        return p


def _scan_bounded(repo_root, pipeline_dir, on_late=None):
    """Run one project's scan with a timeout. Returns (branches, error) tuple.

    On timeout or exception, returns ([], error_string) so the queue keeps moving: a stuck git
    fetch must not block the whole tab. The thread of a timed-out scan is not stopped; when it
    finishes after all, on_late(branches, error) is called once with its result, on that thread."""
    import app
    result = {"branches": None, "error": None}
    handover = threading.Lock()
    timed_out = {"yes": False}

    def _target():
        try:
            branches = app._list_unmerged_branches_uncached(
                force_fetch=True, repo_root=repo_root, pipeline_dir=pipeline_dir
            )
            result["branches"] = branches
            result["error"] = None
        except Exception as e:  # noqa: BLE001
            result["branches"] = []
            result["error"] = f"{type(e).__name__}: {e}"
        with handover:
            result["finished"] = True
            late = timed_out["yes"]
        if late and on_late:
            on_late(result["branches"], result["error"])

    t = threading.Thread(target=_target, daemon=True)
    t.start()
    t.join(timeout=BRANCH_SCAN_TIMEOUT_S)
    with handover:
        if not result.get("finished"):
            timed_out["yes"] = True
            return [], f"Scan timed out after {BRANCH_SCAN_TIMEOUT_S}s"
    return result["branches"], result["error"]


def _store_late_scan(project, started_at, branches, err):
    """The result of a scan that finished after its timeout. Stored unless it failed or a newer scan has stored its own list meanwhile. `at` is the scan's start, so
    the list is as old as it really is."""
    import event_stream
    root = project["repoRoot"]
    if err:
        return
    with _lock:
        entry = _state["cache"].get(root) or {}
        if entry.get("startedAt", 0.0) > started_at:
            return
        _state["cache"][root] = {
            "at": min(entry.get("at", started_at), started_at), "branches": branches, "error": None,
            "pipelineDir": project["pipelineDir"], "startedAt": started_at, "finishedAt": time.time(),
        }
    if event_stream.digest(branches) != event_stream.digest(entry.get("branches")):
        event_stream.announce("branch-list-changed", project=root)


def _refresh_stale(projects=None):
    """Background thread body: drain the queue, recomputing one project at a time until it is empty. Optional `projects` are enqueued first. The thread slot is cleared in the
    same lock hold that finds the queue empty, so a request that enqueues meanwhile either lands in this drain or starts a new thread. A failure stamps the entry anyway
    (keeping any previous list, with the error beside it) so a broken repo is retried at the next TTL, not on every request. A scan that only ran past its timeout
    replaces that entry when it finishes (_store_late_scan)."""
    import event_stream
    me = threading.current_thread()
    if projects:
        with _lock:
            _enqueue_locked(projects)
    try:
        for p in iter(_pop_next, None):
            with _lock:
                started = _requested.get(p["repoRoot"], 0)
            started_at = time.time()
            branches, err = _scan_bounded(p["repoRoot"], p["pipelineDir"],
                                          on_late=lambda b, e, p=p, at=started_at: _store_late_scan(p, at, b, e))
            if err:
                print(f"[branches] project {p['label']} failed (non-fatal): {err}", file=sys.stderr)
            with _lock:
                previous = _state["cache"].get(p["repoRoot"]) or {}
                if err:
                    branches = previous.get("branches") or []  # a failed scan knows nothing about the branches: the last good list stays, the error beside it
                if not (err and previous.get("startedAt") == started_at):  # else the late result of this very scan is stored already
                    _state["cache"][p["repoRoot"]] = {
                        "at": time.time(),
                        "branches": branches,
                        "error": err,
                        "pipelineDir": p["pipelineDir"],
                        "startedAt": started_at,
                        "finishedAt": time.time(),
                    }
                _served[p["repoRoot"]] = started
                _scan_done.notify_all()
                _current["root"] = None
            if event_stream.digest(branches) != event_stream.digest(previous.get("branches")):
                event_stream.announce("branch-list-changed", project=p["repoRoot"])
    finally:
        with _lock:
            if _state["thread"] is me:
                _state["thread"] = None
            _current["root"] = None


def request_refresh(project_root):
    """Queue one project at the FRONT of the scan, regardless of its TTL (an event-driven ask, not a schedule). A project already being scanned is left alone."""
    real = os.path.realpath(project_root or "")
    project = next((p for p in registered_projects(None) if p["repoRoot"] == real), None)
    if project is None:
        return
    with _lock:
        if real == _current["root"]:
            return
        _queue[:] = [q for q in _queue if q["repoRoot"] != real]
        _queue.insert(0, project)
        _ensure_thread_locked()


def project_scan_states(active_root):
    """[{label, repoRoot, state}] for every other registered project; state is one of scanning, queued, failed, ready, pending."""
    others = [p for p in registered_projects(active_root) if not p["active"]]
    with _lock:
        current = _current["root"]
        queued = {q["repoRoot"] for q in _queue}
        cache = dict(_state["cache"])
    out = []
    for p in others:
        root = p["repoRoot"]
        entry = cache.get(root)
        if root == current:
            state = "scanning"
        elif root in queued:
            state = "queued"
        elif entry is not None and entry.get("error"):
            state = "failed"
        elif entry is not None:
            state = "ready"
        else:
            state = "pending"
        out.append({"label": p["label"], "repoRoot": root, "state": state})
    return out


def other_project_branches(active_root, prefer_root=None):
    """({project tag -> branches}, pending labels). Never blocks on git: returns the cache and queues anything stale for the refresh thread. prefer_root, if stale, goes to the front."""
    others = [p for p in registered_projects(active_root) if not p["active"]]
    ttl, now = _ttl_seconds(), time.time()
    with _lock:
        cache = dict(_state["cache"])
        stale = [p for p in others if now - (cache.get(p["repoRoot"]) or {}).get("at", 0.0) >= ttl]
        _enqueue_locked(stale, prefer_root)
        _ensure_thread_locked()
    result, pending = [], []
    for p in others:
        entry = cache.get(p["repoRoot"])
        if entry is None:
            pending.append(p["label"])
            continue
        result.append((p, entry["branches"]))
    return result, pending


def failed_project_labels() -> list[str]:
    """Labels of the registered projects whose last branch-list refresh failed (their cache entry carries a truthy `error`), sorted. A failed root with no
    registered label is named by its repo root, so a real failure is never silently dropped. Returns [] when nothing failed."""
    with _lock:
        failed = [root for root, entry in _state["cache"].items() if (entry or {}).get("error")]
    if not failed:
        return []
    labels = {p["repoRoot"]: p["label"] for p in registered_projects(None)}
    return sorted(labels.get(root, root) for root in failed)


def scan_status():
    """Current scan progress: pending list (queued but not yet started) and errors list (timed out or failed).

    Used by the `scan` field in the route response so the UI can show what is still loading and what went wrong.
    Projects currently being scanned (the one the background thread is working on) are omitted from both lists
    -- they are in flight, not pending or errored.
    """
    with _lock:
        current = _current["root"]
        queued = [q for q in _queue if q["repoRoot"] != current]
        cache = dict(_state["cache"])
    pending = [
        {"label": q["label"], "state": "pending", "startedAt": None}
        for q in queued
    ]
    errors = []
    for root, entry in cache.items():
        if not entry or not entry.get("error"):
            continue
        labels = {p["repoRoot"]: p["label"] for p in registered_projects(None)}
        label = labels.get(root, root)
        errors.append({
            "label": label,
            "error": entry["error"],
        })
    return {"pending": pending, "errors": errors}


def scan_one_now(project_root_or_label):
    """Scan one project immediately, ahead of the queue. Used by the /scan-project route.

    Takes either a label or a repo root. Returns the cached entry (branches + error) for that project
    after a scan that started after this call completes (waits up to BRANCH_SCAN_TIMEOUT_S + 0.5 s, queue time included). If the project is not registered,
    returns (None, "unknown project").
    """
    real = None
    for p in registered_projects(None):
        if p["label"] == project_root_or_label or p["repoRoot"] == project_root_or_label:
            real = p["repoRoot"]
            break
    if real is None:
        return None, "unknown project"

    # Enqueue at front and wait for it
    project = next(p for p in registered_projects(None) if p["repoRoot"] == real)
    with _lock:
        _requested[real] = _requested.get(real, 0) + 1
        target = _requested[real]
        # Front of the queue even when this root is being scanned right now: that scan started before this request, so it cannot satisfy it.
        _queue[:] = [q for q in _queue if q["repoRoot"] != real]
        _queue.insert(0, project)
        _ensure_thread_locked()

    # Wait until a scan that started after this call has stored its result (or the bound runs out).
    # The bound includes time queued behind other roots; the +0.5 s lets the worker's own timeout write land first.
    deadline = time.monotonic() + BRANCH_SCAN_TIMEOUT_S + 0.5
    with _scan_done:
        while _served.get(real, 0) < target:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            _scan_done.wait(remaining)
        served = _served.get(real, 0) >= target
    with _lock:
        entry = _state["cache"].get(real) or {}
    if served:
        return entry, entry.get("error")
    return entry, f"Scan did not finish within {BRANCH_SCAN_TIMEOUT_S}s"


def combined_branches(active_branches, active_root):
    """(rows, pending project labels): combined_branches_with_notices without the notices. Kept so callers that have not moved to the 3-tuple keep their contract."""
    rows, pending, _notices = combined_branches_with_notices(active_branches, active_root)
    return rows, pending


def combined_branches_with_notices(active_branches, active_root):
    """Active project's branches first (their existing order), then each other project's, projects A-Z and oldest push first within one. Every row is a copy carrying a
    `project` tag, so the cached lists are never mutated. Returns (rows, pending project labels)."""
    projects = registered_projects(active_root)
    active = next((p for p in projects if p["active"]), None)
    rows = []
    if active_branches:
        tag = project_tag(active) if active else {"label": "active project", "repoRoot": active_root or "", "active": True}
        rows.extend({**b, "project": tag} for b in active_branches)
    others, pending = other_project_branches(active_root)
    with _lock:
        scanning = _current["root"]
    if scanning:
        scanning_labels = {p["repoRoot"]: p["label"] for p in projects}
        pending = [label for label in pending if label != scanning_labels.get(scanning)]
    for p, branches in sorted(others, key=lambda pb: pb[0]["label"].lower()):
        tag = project_tag(p)
        rows.extend({**b, "project": tag} for b in sorted(branches, key=lambda b: b.get("pushedAt") or ""))
    # One notice per other project whose last scan failed. Its rows are already absent above; the notice says why, instead of dropping it silently.
    with _lock:
        cache_now = dict(_state["cache"])
    notices = [
        {"projectId": p["repoRoot"], "message": (cache_now.get(p["repoRoot"]) or {}).get("error")}
        for p in sorted((p for p in projects if not p["active"]), key=lambda p: p["label"].lower())
        if (cache_now.get(p["repoRoot"]) or {}).get("error")
    ]
    return rows, pending, notices


_remote_reader = None  # test seam: passed to remote_identity.read_origin_remote; None = real git


def _raw_registry_entries():
    """The registry entries that name a repoRoot, as stored (pipelineDir not defaulted)."""
    from app import read_project_registry
    return [e for e in read_project_registry() if isinstance(e, dict) and e.get("repoRoot")]


def _names_pipeline_dir(real):
    """True when the registry entry for this repo root names its own pipelineDir."""
    return any(os.path.realpath(e["repoRoot"]) == real and bool(e.get("pipelineDir")) for e in _raw_registry_entries())


def _partner_pipeline_dir(real, own_remote):
    """pipelineDir of the one OTHER registry entry that names a pipelineDir and whose origin normalizes to own_remote. None when there is no such entry or
    its origin is unreadable. Raises RuntimeError naming the labels when more than one partner matches."""
    from remote_identity import normalize_remote, read_origin_remote
    partners = {}  # real repo root -> (label, pipelineDir)
    for e in _raw_registry_entries():
        other = os.path.realpath(e["repoRoot"])
        pdir = e.get("pipelineDir")
        if other == real or not pdir or other in partners:
            continue
        if not os.path.exists(os.path.join(other, ".git")):
            continue
        if normalize_remote(read_origin_remote(other, _remote_reader) or "") == own_remote:
            partners[other] = (e.get("label") or os.path.basename(other), pdir)
    if not partners:
        return None
    if len(partners) > 1:
        labels = ", ".join(sorted(label for label, _ in partners.values()))
        raise RuntimeError(f"several registered projects share the remote {own_remote} and name a queue folder: {labels}")
    return next(iter(partners.values()))[1]


def resolve_scope(project_root, active_root):
    """What a branch action (merge, discard, verdict) must act on. None = the active project (also when `project_root` is absent or is the active root):
    the caller keeps its existing code path. A dict {label, repoRoot, pipelineDir, repoPath, qdir} for another registered project. An unknown project raises
    LookupError so the route answers 404: a given-but-unknown project never falls back to the active one."""
    from pathlib import Path
    if not project_root:
        return None
    real = os.path.realpath(project_root)
    if active_root and real == os.path.realpath(active_root):
        return None
    for p in registered_projects(active_root):
        if p["repoRoot"] == real and not p["active"]:
            if not _names_pipeline_dir(real):
                from remote_identity import normalize_remote, read_origin_remote
                own_remote = normalize_remote(read_origin_remote(real, _remote_reader) or "")
                partner = _partner_pipeline_dir(real, own_remote) if own_remote else None
                if partner:
                    p = {**p, "pipelineDir": partner}
            return {**p, "repoPath": Path(real), "qdir": Path(p["pipelineDir"]) / "queue"}
    raise LookupError(f"'{project_root}' is not a registered project")


def find_cached_other_project_branch(scope, branch):
    """Cache-only lookup for a branch of a non-active project. Returns the cache entry (a dict with `repoRoot`, `at`, `branches`, `error`) if the project has a cached list
    and that list names the branch, else None.

    Never calls refresh_branches, request_refresh, subprocess, or git: it is strictly a read of the in-process cache. Used by find_or_refresh_other_project_branch as the
    first (and post-refresh) probe so the refresh path is a single point of change."""
    with _lock:
        cache = dict(_state["cache"])
    real = os.path.realpath(scope["repoRoot"])
    entry = cache.get(real)
    if not entry:
        return None
    row = next((b for b in entry["branches"] if b["branch"] == branch), None)
    if not row:
        return None
    return {"repoRoot": real, "at": entry["at"], "branches": list(entry["branches"]), "error": entry.get("error")}


def find_or_refresh_other_project_branch(scope, branch):
    """find_other_project_branch, but when that project has no cached list that names the branch (the cache is only filled once the tab has asked for `?projects=all`,
    and a list can be up to TTL old), compute the project's list now, exactly like merge and discard do, and look again. Without this a verdict for a pushed branch of a
    registered project was parked in pending_verdicts, which nothing drains for a non-active project. A failed refresh counts as 'not listed'."""
    cached = find_cached_other_project_branch(scope, branch)
    if cached:
        row = next((b for b in cached["branches"] if b["branch"] == branch), None)
        return cached["repoRoot"], row
    try:
        refresh_branches(scope)
    except Exception as e:  # noqa: BLE001 -- the caller falls back to its pending/404 path
        print(f"[branches] refresh for verdict on {scope.get('label')} failed (non-fatal): {type(e).__name__}: {e}", file=sys.stderr)
    cached = find_cached_other_project_branch(scope, branch)
    if cached:
        row = next((b for b in cached["branches"] if b["branch"] == branch), None)
        return cached["repoRoot"], row
    return None, None


def refresh_branches(scope):
    """Recompute that project's list NOW (git fetch included) and cache it: an action must gate on the branch as it is, not on a list up to 5 minutes old."""
    import app
    rows = app._list_unmerged_branches_uncached(force_fetch=True, repo_root=scope["repoRoot"], pipeline_dir=scope["pipelineDir"],
                                                fetch_timeout=app._ACTION_FETCH_TIMEOUT_SECONDS)
    with _lock:
        _state["cache"][scope["repoRoot"]] = {"at": time.time(), "branches": rows, "error": None, "pipelineDir": scope["pipelineDir"]}
    return rows


def after_action(scope):
    """After a merge/discard/verdict in another project: recompute its list so the card disappears (or changes) on the next poll. A failure only marks the
    entry stale so the background refresh redoes it; the action itself already succeeded."""
    try:
        refresh_branches(scope)
    except Exception as e:  # noqa: BLE001
        print(f"[branches] refresh after action failed for {scope.get('label')} (non-fatal): {e}", file=sys.stderr)
        with _lock:
            entry = _state["cache"].get(scope["repoRoot"])
            if entry:
                entry["at"] = 0.0


def patch_verdict_cache(scope, branch, verdict, reasons, head_sha, record=None):
    """Update the cached row for a branch in a non-active project with a new verdict without recomputing the whole list.

    A verdict does not change which branches exist, only their label. So we patch the cached row in place and mark the entry stale (at=0.0) so the next
    background refresh redoes it. Merge/discard still call after_action() because a card can disappear.

    Returns None on success, an error string on failure (the verdict was still recorded; only the cache patch failed).
    scope None is the active (home) project: its list is app's own cache, patched by app.patch_home_verdict_cache with the same refusals.
    """
    if scope is None:
        import app  # lazy: the home project's list lives in app.py
        return app.patch_home_verdict_cache(branch, verdict, reasons, head_sha, record)
    with _lock:
        cache = dict(_state["cache"])
    entry = cache.get(scope["repoRoot"])
    if not entry:
        return "no cached list for project"
    # A cached list built for a different pipeline dir must not be patched by a caller that names another one.
    if entry.get("pipelineDir") and scope.get("pipelineDir") and os.path.realpath(str(scope["pipelineDir"])) != os.path.realpath(str(entry["pipelineDir"])):
        return f"scope mismatch: cached list for project was built for pipeline dir '{entry['pipelineDir']}'"
    row = next((b for b in entry["branches"] if b["branch"] == branch), None)
    if not row:
        return f"branch '{branch}' not in cached list"
    # A verdict is for one commit; a cached row for a different head must not take it.
    if row.get("headSha") and head_sha and row["headSha"] != head_sha:
        return f"head sha mismatch for '{branch}': cached row is for {row['headSha']}, verdict is for {head_sha}"
    row["verdict"] = verdict
    row["reasons"] = list(reasons) if reasons else []
    row["stale"] = False
    # source / verifiedAt are what a card shows next to the badge (tooltip, detail view); a patched row must carry them like a recomputed one does.
    if isinstance(record, dict):
        row["source"] = record.get("source")
        row["verifiedAt"] = record.get("verifiedAt")
    with _lock:
        current = _state["cache"].get(scope["repoRoot"])
        if current:
            current["at"] = 0.0
    return None


def find_other_project_branch(project_root, branch):
    """(project, branch row) for a cached branch of a NON-active project, else (None, None). The commits endpoint's "only act on what we offered" gate."""
    with _lock:
        cache = dict(_state["cache"])
    real = os.path.realpath(project_root or "")
    entry = cache.get(real)
    if not entry:
        return None, None
    row = next((b for b in entry["branches"] if b["branch"] == branch), None)
    return (real, row) if row else (None, None)


def kick_project_refresh(scope):
    """Expire that project's cached list and enqueue a background refresh, returning immediately.

    Mirrors the pattern in routes/pipeline_1_more.py: mark the entry stale (at=0.0) so the TTL probe treats it as expired, then request_refresh to push it to the front of the
    scan queue. The background thread does the git work; this function never blocks on it. A failure to expire is logged and ignored -- the project will be retried at the next
    TTL anyway. Does NOT call refresh_branches synchronously."""
    try:
        expire(scope["repoRoot"])
        request_refresh(scope["repoRoot"])
    except Exception as e:  # noqa: BLE001
        print(f"[branches] kick_project_refresh failed for {scope.get('label')} (non-fatal): {type(e).__name__}: {e}", file=sys.stderr)
