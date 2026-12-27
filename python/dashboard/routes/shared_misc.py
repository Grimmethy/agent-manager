from flask import Blueprint, abort, jsonify, request

import socket
import json
from pathlib import Path
import os
import string
import hashlib
import tempfile
import threading
import time

# The app.py helpers these views call (BRAIN_DUMP_NEEDS_ATTENTION_STATES, QUEUE_STATES, _NEEDS_CLARIFICATION_REASON_TEXT, _adhoc_task_excerpt, _brain_dump_entries_with_task_status, _brain_dump_needs_attention_count, _fire_alert_webhook, _is_real_ship, _scan_recently_completed_tasks, alerts_path, list_unmerged_branches, logger, queue_dir, read_json_safe, read_project_history, task_summary) are
# imported lazily inside each view: app.py imports THIS module to register the
# blueprint, so a top-level `from app import ...` is a circular import that only
# fails when app.py is the entrypoint (how the dashboard runs). By the time a view
# runs, app.py is fully initialised and the import is just a dict lookup. (Same
# pattern as routes/concepts.py, routes/second_brain.py, routes/reports.py.)

shared_misc_bp = Blueprint("shared-misc-bp", __name__)

# Keys the adhoc/drafting row builder (api_adhoc_tasks.task_row) reads directly from a
# task record: the displayed title and the createdAt sort key. id, domain and dependsOn
# are read with defaults (filename stem / None), so they are deliberately NOT required.
_TASK_RECORD_KEYS = ("title", "createdAt")


def is_task_record(data) -> bool:
    """True only for a dict containing every key in _TASK_RECORD_KEYS. Guards the
    drafting rglob scan against non-task JSON (lists, strings, partial dicts)."""
    return isinstance(data, dict) and all(k in data for k in _TASK_RECORD_KEYS)

# Queue-cache parse failures: src/queue-cache.js keeps them in the cache file's "parseFailures"
# map (keyed by directory/file/mtime) and only for the open queue stages, never done/. This
# mirrors the JS cacheRoot/cacheFileFor naming so Python reads the same cache file.
_PARSE_FAILURE_OPEN_DIRS = ("pending", "adhoc", "review", "approved", "blocked", "needs-clarification")
_QUEUE_CACHE_VERSION = 1


def _queue_cache_file(dir_path) -> Path:
    real = os.path.realpath(str(dir_path))
    digest = hashlib.sha1(real.encode("utf-8")).hexdigest()[:12]
    override = os.environ.get("AGENT_MANAGER_QUEUE_CACHE_DIR")
    if override:
        root = Path(override)
    elif os.path.isdir("/dev/shm") and os.access("/dev/shm", os.W_OK):
        root = Path("/dev/shm/agent-manager-queue-cache")
    else:
        root = Path(tempfile.gettempdir()) / "agent-manager-queue-cache"
    return root / f"{digest}.json"


def _parse_failure_records(qdir) -> list:
    """Parse-failure records (dicts with file, dir, error, firstSeen) for the open queue
    stages under qdir. Empty when the cache is disabled or nothing is recorded."""
    if not qdir or os.environ.get("AGENT_MANAGER_QUEUE_CACHE", "").strip().lower() == "false":
        return []
    records = []
    for stage in _PARSE_FAILURE_OPEN_DIRS:
        state_dir = Path(qdir) / stage
        if not state_dir.is_dir():
            continue
        try:
            saved = json.loads(_queue_cache_file(state_dir).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(saved, dict) or saved.get("version") != _QUEUE_CACHE_VERSION:
            continue
        if saved.get("dir") != os.path.realpath(str(state_dir)):
            continue
        failures = saved.get("parseFailures")
        if not isinstance(failures, dict):
            continue
        records.extend(r for r in failures.values() if isinstance(r, dict))
    return records


@shared_misc_bp.route("/api/ping")
def api_ping():
    # Identity endpoint for the companion app's server-list health check. Shape mirrors
    # TheAgent's /api/ping ({app, name, version}) so one client convention covers both.
    return jsonify({"app": "agent-manager", "name": socket.gethostname(), "version": "1"})


@shared_misc_bp.route("/api/alerts")
def api_alerts():
    """Companion app's notification-bell feed (Android: AlertPoller.kt polls this every
    ~15 min while a machine's bell is on). Surfaces exactly the "needs a human" states
    the dashboard's own nav badges already flag -- blocked/needs-clarification/
    awaiting-confirm queue tasks, plus a stuck-actioned Brain Dump entry
    (BRAIN_DUMP_NEEDS_ATTENTION_STATES, the same set _brain_dump_needs_attention_count
    already uses) -- as individually-id'd alerts.

    Always returns the CURRENT full set, not a delta: the client already owns
    de-duplication and backlog suppression (a freshly-linked machine swallows existing
    history silently, only notifies from the next genuinely-new id onward -- see
    AlertPoller.pollAll's own comment), so this endpoint just needs to be an honest,
    stable-id snapshot of what's actually outstanding right now. Read-only, never gated
    (see lan_mutation_gate above -- GET is always ungated regardless of caller)."""
    from app import BRAIN_DUMP_NEEDS_ATTENTION_STATES, _NEEDS_CLARIFICATION_REASON_TEXT, _brain_dump_entries_with_task_status, _fire_alert_webhook, alerts_path, logger, queue_dir, read_json_safe
    alerts = []
    qdir = queue_dir()
    if qdir:
        for state, level in (
            ("blocked", "error"),
            ("needs-clarification", "warn"),
            ("awaiting-confirm", "error"),
        ):
            state_dir = qdir / state
            if not state_dir.is_dir():
                continue
            for f in state_dir.glob("*.json"):
                data = read_json_safe(f)
                if not data:
                    continue
                task_id = data.get("id", f.stem)
                title = (data.get("title") or task_id)[:120]
                if state == "blocked":
                    body = data.get("blockedReason") or "Blocked -- see dashboard for details."
                elif state == "needs-clarification":
                    reason = (data.get("needsClarification") or {}).get("reason")
                    body = _NEEDS_CLARIFICATION_REASON_TEXT.get(
                        reason, "Needs clarification -- see dashboard for details.")
                elif data.get("source") == "pipeline_forensics":
                    body = "Forensic root-cause report ready -- review it, then Confirm to file a pipeline-fix candidate."
                else:
                    body = "A delete-containing change is held for confirmation."
                alerts.append({
                    "id": f"task:{state}:{task_id}",
                    "title": title,
                    "level": level,
                    "body": body[:200],
                })

    for e in _brain_dump_entries_with_task_status():
        if e.get("status") == "actioned" and e.get("taskStatus") in BRAIN_DUMP_NEEDS_ATTENTION_STATES:
            entry_id = e.get("id")
            if not entry_id:
                continue
            alerts.append({
                "id": f"brain-dump:{entry_id}",
                "title": (e.get("rawText") or "Brain dump entry")[:120],
                "level": "warn",
                "body": f"Actioned entry's task is {e.get('taskStatus')} -- needs a look.",
            })

    # Queue-cache parse failures: one alert per recorded unreadable/corrupt task file.
    for rec in _parse_failure_records(qdir):
        alerts.append({
            "type": "parse_failure",
            "file": rec.get("file"),
            "directory": rec.get("dir"),
            "error": rec.get("error"),
        })

    # National-backfill event feed (progress-report.js writes alerts.json; see
    # alerts_path()). Was its own duplicate @app.route("/api/alerts") definition after
    # the 2026-08-22 master merge landed both this queue-derived feed (2c66a17) and the
    # file-based one (6de654c) -- Flask refuses to even start with two routes on one
    # rule, so the two sources are merged into this single endpoint instead. File
    # entries already carry their own stable ids ({id, at, level, title, body}), so the
    # client's id-based dedupe works unchanged across both sources.
    generated_at = None
    p = alerts_path()
    if p and p.exists():
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
            generated_at = data.get("generatedAt")
            alerts.extend(data.get("alerts") or [])
        except (OSError, json.JSONDecodeError) as exc:
            logger.warning("Alert feed read failed: %s (%s)", p, exc)
        except Exception:
            logger.exception("Alert feed read failed unexpectedly: %s", p)

    # Webhook notification side-effect (see _fire_alert_webhook): fires for alerts not
    # seen on the previous call. No-op unless AGENT_MANAGER_ALERT_WEBHOOK_URL is set;
    # it never raises by contract, this guard is belt-and-suspenders so the feed itself
    # can't 500 over a notification bug.
    try:
        _fire_alert_webhook(alerts)
    except Exception:
        logger.exception("Alert webhook side-effect failed")

    return jsonify({"generatedAt": generated_at, "alerts": alerts})


@shared_misc_bp.route("/api/tasks/completed")
def api_tasks_completed():
    """Global 'all tasks completed' log across every instance, for the Workers tab
    (2026-09-08, Grimmethy: "an in-app representation of that all tasks completed log
    under the workers... only loads the most recent 25 tasks until I scroll to the
    bottom"). Cursor-paginated via _scan_recently_completed_tasks -- see that function's
    own header for why this reads real task history rather than model_calls."""
    from app import _scan_recently_completed_tasks
    limit = min(max(request.args.get("limit", 25, type=int) or 25, 1), 100)
    before = request.args.get("before")
    rows, next_cursor = _scan_recently_completed_tasks(limit, before_iso=before)
    if next_cursor and next_cursor == before:
        # A cursor that did not move would make the client refetch the same page forever; end pagination instead.
        import logging
        logging.getLogger(__name__).warning("completed-tasks cursor did not advance (%s); ending pagination", before)
        next_cursor = None
    return jsonify({"tasks": rows, "nextCursor": next_cursor})


def _match_hubs(entries, query, read_json):
    """The (id, project, path) hub entries whose HUB label, record id or title contains `query`, ignoring case. An entry whose record cannot be read
    is kept, so it is reported as unreadable instead of looking like it does not match."""
    needle = query.casefold()
    matched = []
    for tid, proj, path in entries:
        data = read_json(path)
        if not isinstance(data, dict) or any(needle in str(v or "").casefold() for v in (tid, data.get("hubLabel"), data.get("title"))):
            matched.append((tid, proj, path))
    return matched


def _sort_hubs(entries, sort_mode, read_json):
    """Hub (id, project, path) entries in the order the Hub Tasks sort choice asks for, the same rule as the active-project listing:
    sort=name is by title, ignoring case; anything else is by priority (lower hubPriority first, unranked after, oldest first). An unreadable record goes last."""
    mode = (sort_mode or "priority").strip().lower()
    def key(entry):
        tid, _proj, path = entry
        data = read_json(path)
        if not isinstance(data, dict):
            return (1, float("inf"), "\uffff", "")
        if mode == "name":
            return (0, 0, str(data.get("title") or tid).casefold(), "")
        hp = data.get("hubPriority")
        rank = hp if isinstance(hp, (int, float)) and not isinstance(hp, bool) else float("inf")
        return (0, rank, data.get("createdAt") or "\uffff", "")
    return sorted(entries, key=key)


@shared_misc_bp.route("/api/queue/<state>")
def api_queue_state(state):
    """Returns {items: [...], total: N}. Incremental loading (2026-07-26, Grimmethy:
    "long task lists take a while to load"): optional ?limit=N&offset=M page the result --
    file METADATA is sorted first (cheap, no content read) and only the requested slice
    ever gets read_json_safe'd, so a 200+-item done/ folder no longer means reading and
    JSON-parsing every single file on every 5s poll, just the page actually being shown."""
    from app import QUEUE_STATES, queue_dir, read_json_safe, task_summary
    project_raw = request.args.get("project")
    if project_raw is not None:
        # Project-aware shape (HUB0485 2/2). Only taken when ?project= is supplied, so
        # existing callers of /api/queue/<state> keep the {items, total} task-summary shape.
        from routes.queue_project_filter import _registry, parse_project_param
        from routes.queue_page_index import dependency_index, list_state_ids, resolve_page_depends_on
        if state not in QUEUE_STATES and state != "drafting":
            abort(404)
        try:
            project_param = parse_project_param(project_raw)
        except ValueError as exc:
            return jsonify({"error": str(exc)}), 400
        # Map the label to concrete registry slugs before touching the index:
        # "active" -> the active project's slug, "all" -> every registered slug,
        # otherwise the (already validated) named slug.
        if project_param == "active":
            from app import _active_project_label
            active_slug = _active_project_label()
            registered = {e.get("label") for e in _registry() if e.get("label")}
            # An active project missing from the registry cannot be looked up by label;
            # queue_page_index treats the "active" sentinel as the live queue_dir().
            project_slugs = [active_slug if active_slug in registered else "active"]
        elif project_param == "all":
            # One label once: the registry can list a project twice (two paths), which listed every one of its rows twice.
            project_slugs = list(dict.fromkeys(e.get("label") for e in _registry() if e.get("label")))
        else:
            project_slugs = [project_param]
        if state == "needs-clarification" and project_param == "all":
            # Cross-project Needs Clarification: one dedup pass over every project's rows, with
            # per-project read failures named in projectErrors instead of blanking the list.
            from needs_clarification_dedup import gather_needs_clarification
            nc_index = dependency_index()

            def _read_nc_rows(slug):
                nc_rows = []
                for tid, proj, path in list_state_ids([slug], state):
                    data = read_json_safe(path)
                    if not isinstance(data, dict):
                        raise ValueError("unreadable task record")
                    nc = data.get("needsClarification") or {}
                    task_id = data.get("id", tid)
                    deps = data.get("dependsOn") or []
                    piece = {"id": task_id, "title": data.get("title"), "state": state, "project": proj,
                             "dependsOn": list(deps) if isinstance(deps, (list, tuple)) else []}
                    row = {
                        "id": task_id,
                        "title": data.get("title"),
                        "state": state,
                        "project": proj,
                        "dependsOn": resolve_page_depends_on(piece, nc_index),
                        "needsClarification": nc,
                        "task_id": tid,
                        "openQuestions": nc.get("openQuestions") if isinstance(nc, dict) else None,
                    }
                    if data.get("status"):
                        row["status"] = data.get("status")
                    nc_rows.append(row)
                return nc_rows

            result = gather_needs_clarification(project_slugs, _read_nc_rows)
            return jsonify({"items": result["items"], "projectErrors": result["projectErrors"]})
        proj_limit = request.args.get("limit", type=int)
        proj_offset = request.args.get("offset", default=0, type=int)
        proj_offset = max(proj_offset or 0, 0)
        entries = sorted(list_state_ids(project_slugs, state))
        # Hub Tasks: ?q= narrows the hubs before paging, so a match is found wherever it would have been in the list.
        is_hubs = state == "coordinating"
        hub_q = (request.args.get("q") or "").strip() if is_hubs else ""
        if hub_q:
            entries = _match_hubs(entries, hub_q, read_json_safe)
        if is_hubs:
            entries = _sort_hubs(entries, request.args.get("sort"), read_json_safe)
        unreadable = []
        total = len(entries)
        page = entries[proj_offset:proj_offset + max(proj_limit, 0)] if proj_limit is not None else entries[proj_offset:]
        index = dependency_index()
        proj_items = []
        for tid, proj, path in page:
            data = read_json_safe(path)
            if not isinstance(data, dict):
                if is_hubs:   # said on the page, not silently left out
                    unreadable.append({"id": tid, "project": proj})
                continue
            deps = data.get("dependsOn") or []
            piece = {
                "id": data.get("id", tid),
                "title": data.get("title"),
                "state": state,
                "project": proj,
                "dependsOn": list(deps) if isinstance(deps, (list, tuple)) else [],
            }
            proj_items.append({
                "id": piece["id"],
                "title": piece["title"],
                "state": state,
                "project": proj,
                "dependsOn": resolve_page_depends_on(piece, index),
            })
            # The needs-clarification table reads the hold (reason, question, options) from each row;
            # without it the Detail column is empty under ?project=. Small, same as task_summary keeps.
            if data.get("needsClarification"):
                proj_items[-1]["needsClarification"] = data.get("needsClarification")
            if data.get("status"):
                proj_items[-1]["status"] = data.get("status")
            if is_hubs:
                proj_items[-1].update(hubLabel=data.get("hubLabel"), subTaskCount=len(data.get("subTasks") or []))
                # What the row shows beside the count (the same fields the active-project listing gives): progress, priority, stuck reason, gate.
                from app import task_summary
                summary = task_summary(data, tid)
                for key in ("progress", "hubPriority", "coordinatorBlocked", "blockedReason", "integrationGate", "hubSerial", "parentHub", "createdAt", "subTasks"):
                    if summary.get(key) is not None:
                        proj_items[-1][key] = summary[key]
        out = {"items": proj_items, "total": total}
        if is_hubs:
            out["projects"] = list(dict.fromkeys(e.get("label") for e in _registry() if e.get("label")))
            out["unreadable"] = unreadable
        return jsonify(out)
    qdir = queue_dir()
    if not qdir:
        return jsonify({"items": [], "total": 0})

    if state == "drafting":
        # Never paginated -- an in-flight claim count is always small (bounded by worker
        # count), nothing like done/'s unbounded historical backlog.
        entries = []
        drafting_root = qdir / "drafting"
        if drafting_root.is_dir():
            for sub in drafting_root.iterdir():
                if not sub.is_dir():
                    continue
                for f in sub.glob("*.json"):
                    data = read_json_safe(f)
                    if data:
                        s = task_summary(data, f.stem)
                        s["claimedBy"] = sub.name
                        entries.append(s)
            for f in drafting_root.glob("*.json"):  # legacy: no subfolder
                data = read_json_safe(f)
                if data:
                    entries.append(task_summary(data, f.stem))
        return jsonify({"items": entries, "total": len(entries)})

    if state not in QUEUE_STATES:
        abort(404)

    limit = request.args.get("limit", type=int)
    offset = request.args.get("offset", default=0, type=int)
    source_filter = (request.args.get("source") or "").strip()

    if state == "coordinating":
        # Never paginated before ordering -- hub counts are small (same "in-flight, bounded"
        # reasoning the drafting branch above already uses), and a family tree can only be
        # built correctly with every hub in hand at once. Builds a parent->children map on
        # `parentHub` (see decompose-loop-autoroute.js / apply-task.js's recordApplyOutcome)
        # and walks it pre-order so a child always renders immediately beneath its parent,
        # tagging `hubDepth` for the frontend's indent -- then pages the flattened result.
        state_dir = qdir / "coordinating"
        by_id = {}
        if state_dir.is_dir():
            for f in state_dir.glob("*.json"):
                data = read_json_safe(f)
                if data and (not source_filter or data.get("source") == source_filter):
                    by_id[data.get("id", f.stem)] = task_summary(data, f.stem)
        explicit_parent = {}
        for tid, entry in by_id.items():
            parent = entry.get("parentHub")
            # A dangling/self/foreign parentHub (parent not among today's coordinating
            # records -- already resolved and moved on, or a cycle) is not used.
            if parent and parent in by_id and parent != tid:
                explicit_parent[tid] = parent
        # Fallback: a hub id sitting in another hub's subTasks[] is ALSO a real parent link
        # -- rewireCoordinatorParent() (src/decompose-loop-autoroute.js) has rewritten
        # subTasks entries to point at a rescuing hub since before `parentHub` existed
        # (2026-09-08), so real families already live in the data this way with no backfill
        # needed; explicit `parentHub` wins when both are present.
        derived_parent = {}
        for tid, entry in by_id.items():
            for st in entry.get("subTasks") or []:
                sid = st.get("id") if isinstance(st, dict) else None
                if sid and sid in by_id and sid != tid:
                    derived_parent.setdefault(sid, tid)

        children_of = {}
        for tid in by_id:
            parent = explicit_parent.get(tid) or derived_parent.get(tid)
            children_of.setdefault(parent, []).append(tid)
        for kids in children_of.values():
            kids.sort(key=lambda tid: by_id[tid].get("createdAt") or "", reverse=True)

        # Root-hub ordering (2026-09-09, Grimmethy: "I'd like the hubs to be sortable
        # either alphabetically by name or by priority ... The highest priority hub should
        # always be worked on next"). Only the ROOT list is reordered -- each family's
        # subtree keeps its newest-first child order from the loop above, so families stay
        # contiguous. `sort=priority` (default): explicit `hubPriority` ascending (LOWER =
        # more urgent), then unranked hubs oldest-first by createdAt (FIFO -- the direct
        # answer to "new hubs being worked before old hubs are finished"). `sort=name`:
        # case-insensitive by title. The same rule the worker claim path uses for this
        # hub's children (src/hub-priority.js), so the tab shows the real work order.
        sort_mode = (request.args.get("sort") or "priority").strip().lower()
        roots = children_of.get(None, [])
        if sort_mode == "name":
            roots.sort(key=lambda tid: (by_id[tid].get("title") or tid).casefold())
        else:
            def _root_key(tid):
                hp = by_id[tid].get("hubPriority")
                rank = hp if isinstance(hp, (int, float)) and not isinstance(hp, bool) else float("inf")
                return (rank, by_id[tid].get("createdAt") or "￿")
            roots.sort(key=_root_key)
        children_of[None] = roots

        ordered = []
        visited = set()

        def walk(tid, depth, family_label):
            if tid in visited:
                return
            visited.add(tid)
            entry = dict(by_id[tid])
            entry["hubDepth"] = depth
            # hubFamily: the topmost hub's own title, carried onto every descendant so the
            # frontend can render a family-header row even on a page that doesn't include
            # the root itself.
            entry["hubFamily"] = family_label if depth > 0 else entry.get("title") or tid
            ordered.append(entry)
            for child_id in children_of.get(tid, []):
                walk(child_id, depth + 1, entry["hubFamily"])

        for root_id in children_of.get(None, []):
            walk(root_id, 0, None)
        # Any hub left unvisited only happens via a parentHub cycle -- append as a root so
        # it still shows up instead of disappearing.
        for tid in by_id:
            if tid not in visited:
                walk(tid, 0, None)

        total = len(ordered)
        page = ordered[offset:offset + limit] if limit is not None else ordered[offset:]
        return jsonify({"items": page, "total": total})

    # Cold call on a large state dir (e.g. done/) used to re-parse every record on
    # each 5s poll -- same symptom the adhoc route already fixed. A short TTL cache
    # keyed by (state, source_filter) plus a lock held across the compute means a
    # cold call pays the parse cost once and overlapping callers share that result.
    cache_key = (state, source_filter)
    with _queue_lock:
        hit = _queue_state_cache.get(cache_key)
        if hit and time.monotonic() - hit[0] < _QUEUE_TTL_S:
            entries, total = hit[1]
        else:
            entries, total = _compute_queue_page(qdir, state, source_filter, offset, limit)
            _queue_state_cache[cache_key] = (time.monotonic(), (entries, total))
    return jsonify({"items": entries, "total": total})


# /api/queue/<state> walks a single state dir (often done/ with thousands of records),
# parsing each JSON file on every poll. A short TTL cache keyed by (state, source_filter)
# plus a lock held across the compute means a cold call pays the parse cost once and
# overlapping callers share that result. Same pattern as the adhoc route cache below.
_QUEUE_TTL_S = 3.0
_queue_state_cache = {}  # (state, source_filter) -> (monotonic time, (entries, total))
_queue_lock = threading.Lock()


def _compute_queue_page(qdir, state, source_filter, offset, limit):
    """Uncached body of the /api/queue/<state> state-dir branch."""
    from app import read_json_safe, task_summary
    entries = []
    total = 0
    state_dir = qdir / state
    if state_dir.is_dir():
        files = sorted(state_dir.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True)
        if source_filter:
            # Filtering by task type (Job Status > Done tab, 2026-08-17: "Done is getting
            # huge, need to filter by task type") needs each file's own `source` field --
            # unlike sorting, that's not derivable from the filename/mtime alone, so this
            # reads every file in the state dir instead of just the requested page. Only
            # pays that cost when a filter is actually selected; the default unfiltered
            # request below keeps the cheap stat-only-sort-then-page-only-read behavior.
            filtered = []
            for f in files:
                data = read_json_safe(f)
                if data and data.get("source") == source_filter:
                    filtered.append((f, data))
            total = len(filtered)
            page = filtered[offset:offset + limit] if limit is not None else filtered[offset:]
            entries = [task_summary(data, f.stem) for f, data in page]
        else:
            total = len(files)
            page = files[offset:offset + limit] if limit is not None else files[offset:]
            for f in page:
                data = read_json_safe(f)
                if data:
                    entries.append(task_summary(data, f.stem))
    return entries, total


# /api/adhoc-tasks walks queue/adhoc, drafting/ and every queue state, parsing each JSON
# file, so a cold call took ~21s. A short TTL cache keyed by (includeDone, queue root) plus a
# lock (held across the compute) means a cold call computes once and overlapping callers
# share that result. Separate from _summary_lock so a slow adhoc compute never blocks /api/summary.
_ADHOC_TTL_S = 3.0
_adhoc_state = {}  # (include_done, tuple of queue dirs) -> (monotonic time, (per_project, projectErrors, skipped))
_adhoc_lock = threading.Lock()


@shared_misc_bp.route("/api/adhoc-tasks")
def api_adhoc_tasks():
    # Adhoc rows merged across every registered project's queue. ?project=<label> narrows
    # to one project (other projects' rows go to filteredOut); ?project=all or absent keeps all.
    # Unknown project -> 400 naming the registered ones. Per-project compute failures go to
    # projectErrors and rejected records to skipped; neither stops the other projects.
    from app import logger, read_project_registry
    from routes.adhoc_project_merge import ALL, merge_adhoc_projects
    include_done = request.args.get("includeDone") == "1"
    project = request.args.get("project") or ALL
    projects = []
    seen = set()
    for entry in read_project_registry():
        if not isinstance(entry, dict):
            continue
        label = entry.get("label")
        pipeline = entry.get("pipelineDir")
        if not label or not pipeline or label in seen:
            continue
        qdir = Path(pipeline) / "queue"
        if not qdir.is_dir():
            continue
        seen.add(label)
        projects.append({"label": label, "repoRoot": entry.get("repoRoot"), "qdir": qdir})
    key = (include_done, tuple(str(p["qdir"]) for p in projects))
    with _adhoc_lock:
        hit = _adhoc_state.get(key)
        if hit and time.monotonic() - hit[0] < _ADHOC_TTL_S:
            per_project, project_errors, skipped = hit[1]
        else:
            per_project, project_errors, skipped = {}, [], []
            for p in projects:
                try:
                    rows, rejected = _compute_adhoc_tasks(p["qdir"], include_done)
                except Exception as exc:
                    logger.exception("adhoc tasks: project %s failed", p["label"])
                    project_errors.append({"project": p["label"], "error": str(exc)})
                    continue
                per_project[p["label"]] = rows
                skipped.extend({"project": p["label"], **r} for r in rejected)
            _adhoc_state[key] = (time.monotonic(), (per_project, project_errors, skipped))
    try:
        merged = merge_adhoc_projects(
            [{"label": p["label"], "repoRoot": p["repoRoot"]} for p in projects], per_project, project)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    return jsonify({
        "tasks": merged["rows"],
        "filteredOut": merged["filteredOut"]["items"],
        "skipped": skipped,
        "projectErrors": project_errors,
    })


def _compute_adhoc_tasks(qdir, include_done):
    """Uncached traversal behind api_adhoc_tasks; returns (sorted adhoc task rows, skipped records rejected by is_task_record)."""
    """Every domain:'adhoc' task across the whole pipeline, in one flat list, with
    whichever queue state it's currently sitting in -- the cross-cutting view
    api_task_anywhere already has the right traversal shape for (drafting/ first,
    per-instance, then every other QUEUE_STATES dir), generalized here from 'find one
    task by id' to 'collect every adhoc task found along the way'. Also checks
    queue/adhoc/ itself, the one real state api_task_anywhere never had to check --
    task-sources.js's own nextAdhocTask() reads directly from there, before a claimed
    task ever reaches pending/, so a task sitting there unclaimed would otherwise be
    invisible to this view.

    An 'adhoc' task is identified by domain=='adhoc' OR an id starting with 'adhoc-'
    (queue-adhoc-task.js's own id convention, also used by the Brain Dump tab's
    'Process Now' button injection) -- domain alone isn't reliable since a caller can
    omit --domain (queue-adhoc-task.js then falls back to the first key in
    task-domains.json, not necessarily 'adhoc').

    done/ is SKIPPED by default (?includeDone=1 opts in) -- confirmed live 2026-08-22
    this endpoint was timing out (reported "timed out after 8s" from the dashboard
    itself) once queue/done/ grew to ~3900 files: reading+parsing every one of them on
    every single poll of this tab, on Flask's single-threaded dev server, starved
    concurrent requests (nav badge polling, other tabs, the phone app) regardless of
    how fast any one request actually was in isolation. done/ tasks aren't what this
    view exists to track anyway -- the whole point is active (in-progress) and stuck
    (blocked) work, both already excluded from that giant folder."""
    from app import QUEUE_STATES, _adhoc_task_excerpt, logger, read_json_safe

    def is_adhoc(data, task_id):
        return data.get("domain") == "adhoc" or task_id.startswith("adhoc-")

    # dependsOn visibility (2026-08-22, Grimmethy: "systematic way to prioritize what
    # order adhoc tasks get completed in") -- answered by the lanes' own rule
    # (src/dependency-release.js), so a human looking at this list sees the SAME "is this
    # actually unblocked" answer the claim logic itself uses. Asked once for all rows.
    def fill_dependency_status(rows):
        import dependency_rule
        try:
            answers = dependency_rule.released(qdir.parent, [e["id"] for row in rows for e in row["dependsOn"] or []])
        except RuntimeError as e:
            logger.warning("adhoc tasks: cannot check dependencies, shown as not satisfied: %s", e)
            return
        for row in rows:
            for entry in row["dependsOn"] or []:
                entry["satisfied"] = bool(answers.get(entry["id"]))

    def task_row(data, task_id, state):
        return {
            "id": task_id,
            "title": data.get("title") or task_id,
            "state": state,
            "createdAt": data.get("createdAt"),
            "excerpt": _adhoc_task_excerpt(data),
            "plan": data.get("plan"),
            "dependsOn": [{"id": str(d), "satisfied": False} for d in data.get("dependsOn") or []] or None,
        }

    tasks = []
    skipped = []

    adhoc_dir = qdir / "adhoc"
    if adhoc_dir.is_dir():
        for f in adhoc_dir.glob("*.json"):
            data = read_json_safe(f)
            if data and is_adhoc(data, f.stem):
                tasks.append(task_row(data, data.get("id", f.stem), "adhoc"))

    drafting_root = qdir / "drafting"
    if drafting_root.is_dir():
        for f in drafting_root.rglob("*.json"):
            data = read_json_safe(f)
            if not is_task_record(data):
                skipped.append({"file": str(f.relative_to(qdir)), "reason": "not a task record (needs title and createdAt)"})
                logger.warning("skipping non-task JSON in drafting scan: %s", f)
                continue
            task_id = data.get("id", f.stem)
            if not is_adhoc(data, task_id):
                continue
            tasks.append(task_row(data, task_id, f"drafting:{f.parent.name}"))

    for state in QUEUE_STATES:
        if state == "done" and not include_done:
            continue
        state_dir = qdir / state
        if not state_dir.is_dir():
            continue
        for f in state_dir.glob("*.json"):
            data = read_json_safe(f)
            if not data:
                continue
            task_id = data.get("id", f.stem)
            if not is_adhoc(data, task_id):
                continue
            tasks.append(task_row(data, task_id, state))

    fill_dependency_status(tasks)
    tasks.sort(key=lambda t: t.get("createdAt") or "", reverse=True)
    return tasks, skipped


# /api/summary is polled every 5s per open browser tab and used to json-parse every record in
# queue/done/ (~2,400 files, ~180KB each) plus every adhoc-candidate record on EVERY poll,
# just to split doneShipped from doneNoop and count adhoc tasks. On the spinning media
# drive, with ollama reloading a model from it, that took 28s live (2026-09-29): polls piled
# up and the header read "disconnected". Three layers fix it: a per-record verdict cache
# keyed by (path, mtime_ns, size) so a poll stats files instead of re-parsing them, a short
# TTL cache of the whole payload, and single-flight -- one recompute at a time, with any
# overlapping caller served the last good payload flagged "stale": true instead of stacking.
_SUMMARY_TTL_S = 3.0
_summary_state = {"entry": None}  # (qdir key, monotonic time, counts) -- one atomic assignment
_summary_lock = threading.Lock()
_verdict_cache = {}


def _cached_verdict(kind, path, compute, seen):
    """compute(record-or-None) memoized per (kind, path, mtime_ns, size). A file that vanished
    between listing and stat yields None. Only ever called under _summary_lock, so pruning
    via `seen` in _compute_summary_counts cannot race another pass."""
    from app import read_json_safe
    try:
        st = path.stat()
    except OSError:
        return None
    key = (kind, str(path), st.st_mtime_ns, st.st_size)
    seen.add(key)
    if key not in _verdict_cache:
        _verdict_cache[key] = bool(compute(rec if isinstance(rec := read_json_safe(path), dict) else None))  # a stray list/string/null file is not a record
    return _verdict_cache[key]


def _compute_summary_counts(qdir):
    from app import QUEUE_STATES, _brain_dump_entries_with_task_status, _brain_dump_needs_attention_count, _is_real_ship, list_unmerged_branches
    seen = set()
    counts = {s: 0 for s in QUEUE_STATES}
    counts["drafting"] = 0
    # Suppressed entries are hidden from every list view (routes/brain_dump.py) and must not
    # count toward the nav badges either -- the Filed Findings badge read 13 while the tab
    # listed 5, the other 8 having been suppressed (2026-09-19).
    bd_entries = [e for e in _brain_dump_entries_with_task_status() if not e.get("suppressed")]
    # Split human notes from machine-raised findings (2026-09-14: Brain Dump tab went
    # human-only, everything with a `raisedBy` moved to Filed Findings -- see
    # routes/brain_dump.py's _filtered_brain_dump_view for the full reasoning) so each
    # nav badge counts only its own half.
    human_bd_entries = [e for e in bd_entries if not e.get("raisedBy")]
    filed_entries = [e for e in bd_entries if e.get("raisedBy")]
    # Unprocessed (captured/sorted) PLUS actioned-but-stuck -- see
    # BRAIN_DUMP_NEEDS_ATTENTION_STATES's own header for why the latter half exists: a
    # stuck-actioned entry previously gave zero nav-level signal at all.
    counts["brain-dump"] = (
        sum(1 for e in human_bd_entries if e.get("status") != "actioned")
        + _brain_dump_needs_attention_count(human_bd_entries)
    )
    from routes.brain_dump import is_filed_note
    counts["filed"] = (
        sum(1 for e in filed_entries if e.get("status") != "actioned" and not is_filed_note(e))
        + _brain_dump_needs_attention_count(filed_entries)
    )
    # Cached (list_unmerged_branches(force=False)) -- this route is polled every 5s by
    # the nav badge cycle, and a live `git fetch` on every single poll would be both slow
    # and needlessly hammer the remote. The dedicated /api/git/unmerged-branches route
    # (used when the tab is actually open) always forces a fresh fetch instead.
    # wait=False: a merge or a restart drops the list, and rebuilding it here made /api/summary time out. Not computed yet -> no count this time.
    branches = list_unmerged_branches(wait=False)
    if branches is not None:
        counts["branches"] = len(branches)
    if not qdir:
        return counts

    for state in QUEUE_STATES:
        state_dir = qdir / state
        counts[state] = len(list(state_dir.glob("*.json"))) if state_dir.is_dir() else 0
    # "Done" headline split (2026-08-25, "24 of 25 'shipped' tasks produced zero
    # code"): a raw queue/done/ count treats no-ops -- 0-char drafts closed by
    # deterministic-empty-approve or a 3/3 vote on nothing -- as shipped, so the
    # effective ship rate reads 25/25 when it is really 1/25. doneShipped only counts
    # records _is_real_ship() says actually merged code; doneNoop is the rest, so a
    # consumer can show BOTH numbers instead of one misleading "completed" total.
    done_dir = qdir / "done"
    shipped = noop = 0
    if done_dir.is_dir():
        for f in done_dir.glob("*.json"):
            if _cached_verdict("ship", f, _is_real_ship, seen):
                shipped += 1
            else:
                noop += 1
    counts["doneShipped"] = shipped
    counts["doneNoop"] = noop
    drafting_root = qdir / "drafting"
    if drafting_root.is_dir():
        counts["drafting"] = len(list(drafting_root.rglob("*.json")))
    # Adhoc Tasks nav badge: two separate counts, not one folded-together number
    # (Grimmethy, 2026-08-22: "It's just as important to know how many in process there
    # are so that we know how much work the system already has to work on" -- the badge
    # used to be JUST the awaiting-confirm count, which read as a flat "0" any time
    # nothing needed a confirm click even while real work was actively blocked or
    # in flight, exactly the "inaccurately showing 0" complaint this replaces).
    # adhocBlocked: blocked + needs-clarification + awaiting-confirm -- every state that
    # means a human's attention is the thing standing between this task and progress,
    # same states api_task_archive() already treats as one bucket for that reason.
    # adhocInProgress: everything else still moving on its own (queue/adhoc/ itself,
    # unclaimed; pending; drafting; review; approved) -- not a problem, just backlog size.
    def is_adhoc_record(data, task_id):
        return data.get("domain") == "adhoc" or task_id.startswith("adhoc-")

    def count_adhoc_in(dir_path):
        if not dir_path.is_dir():
            return 0
        n = 0
        for f in dir_path.glob("*.json"):
            if _cached_verdict("adhoc", f, lambda data, f=f: data and is_adhoc_record(data, data.get("id", f.stem)), seen):
                n += 1
        return n

    adhoc_blocked = sum(count_adhoc_in(qdir / s) for s in ("blocked", "needs-clarification", "awaiting-confirm"))
    adhoc_in_progress = sum(count_adhoc_in(qdir / s) for s in ("pending", "review", "approved")) \
        + count_adhoc_in(qdir / "adhoc")
    if drafting_root.is_dir():
        for f in drafting_root.rglob("*.json"):
            if _cached_verdict("adhoc", f, lambda data, f=f: data and is_adhoc_record(data, data.get("id", f.stem)), seen):
                adhoc_in_progress += 1
    counts["adhocBlocked"] = adhoc_blocked
    counts["adhocInProgress"] = adhoc_in_progress
    for k in [k for k in _verdict_cache if k not in seen]:
        del _verdict_cache[k]
    return counts


def _with_memory(counts, qdir=None):
    """The cached queue counts plus the host-memory state for the header chip, and the queue-events journal counter. Computed per call, NOT cached with the counts:
    each is one tiny file read (see memory_status.py and queue_events_status.py) and the chip must show a pressure change on the very next refresh."""
    import memory_status
    import event_stream
    import queue_events_status
    return {**dict(counts), "memory": memory_status.memory_status(), "queueEvents": queue_events_status.queue_events_status(qdir), "eventStream": event_stream.hub_status()}


@shared_misc_bp.route("/api/memory/unload-ollama", methods=["POST"])
def api_memory_unload_ollama():
    """The header chip's owner-only button: ask the gpu-broker to unload its Ollama models. The broker refuses (403) unless it was started with
    AGENT_MANAGER_MEM_RELIEF_OLLAMA=owner, and a broker without the route answers 404; both are passed through so the page can hide the button."""
    import memory_status
    status, body = memory_status.unload_ollama(who="dashboard")
    return jsonify(body), status


@shared_misc_bp.route("/api/summary")
def api_summary():
    from app import queue_dir
    qdir = queue_dir()
    key = str(qdir) if qdir else None

    import event_stream

    def fresh_value():
        # The 3 s cache is also dropped when the event stream announced a queue change since the payload was computed: a page told "counts changed" must get the new counts.
        entry = _summary_state["entry"]
        if entry and entry[0] == key and time.monotonic() - entry[1] < _SUMMARY_TTL_S and _summary_state.get("gen") == event_stream.generation("counts-changed"):
            return entry[2]
        return None

    def recompute():
        gen = event_stream.generation("counts-changed")      # read BEFORE computing: a change announced while computing must still invalidate this payload
        value = _compute_summary_counts(qdir)
        _summary_state["entry"] = (key, time.monotonic(), value)
        _summary_state["gen"] = gen
        return value

    value = fresh_value()
    if value is not None:
        return jsonify(_with_memory(value, qdir))
    if _summary_lock.acquire(blocking=False):
        try:
            value = fresh_value()
            if value is None:
                value = recompute()
        finally:
            _summary_lock.release()
        return jsonify(_with_memory(value, qdir))
    # Another poll is already recomputing: serve the last good payload for this project
    # (flagged stale) rather than stacking behind it; only a caller with nothing to serve waits.
    entry = _summary_state["entry"]
    if entry and entry[0] == key:
        return jsonify(_with_memory({**entry[2], "stale": True}, qdir))
    with _summary_lock:
        entry = _summary_state["entry"]
        value = entry[2] if entry and entry[0] == key else recompute()
    return jsonify(_with_memory(value, qdir))


@shared_misc_bp.route("/api/browse")
def api_browse():
    """Lists immediate subdirectories of the given path, for the Project tab's folder
    browser. No path -> lists drive letters (Windows) as browsing roots. Permission
    errors on individual entries are skipped, not fatal -- a locked system folder
    shouldn't break browsing everything else alongside it."""
    raw_path = request.args.get("path", "").strip()

    if not raw_path:
        if os.name == "nt":
            drives = [f"{letter}:\\" for letter in string.ascii_uppercase if Path(f"{letter}:\\").exists()]
            return jsonify({"path": "", "parent": None, "entries": [{"name": d, "path": d, "isDir": True, "isGitRepo": False} for d in drives]})
        raw_path = "/"

    path = Path(raw_path)
    if not path.is_dir():
        abort(404)

    entries = []
    try:
        for child in sorted(path.iterdir(), key=lambda p: p.name.lower()):
            try:
                if child.is_dir():
                    entries.append({
                        "name": child.name,
                        "path": str(child),
                        "isDir": True,
                        "isGitRepo": (child / ".git").exists(),
                    })
            except (PermissionError, OSError):
                continue
    except (PermissionError, OSError) as e:
        abort(403, description=str(e))

    parent = str(path.parent) if path.parent != path else None
    return jsonify({"path": str(path), "parent": parent, "entries": entries})


@shared_misc_bp.route("/api/projects/history")
def api_projects_history():
    """Backs the Project tab's dropdown/search of previously-loaded projects. Paths that
    no longer exist on disk are still returned (a project on an unplugged drive, or one
    you're about to reconnect, is still worth remembering) -- filtering happens client-
    side if wanted, this endpoint is just the raw history."""
    from app import read_project_history
    return jsonify({"projects": read_project_history()})
