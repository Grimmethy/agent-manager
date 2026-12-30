"""Project filter helpers for GET /api/queue (HUB0485 1/2).

Self-contained: defines parse_project_param, collect_pieces and resolve_depends_on.
The registry reader and queue_dir() are imported lazily from app, the same way
routes/cloud_dial.py and routes/instances.py import app helpers, so this module
has no top-level import cycle with app.py.

Verified sources (python/dashboard):
  - app.read_project_registry() -> list of {repoRoot, pipelineDir, domainsPath, label}
  - app.queue_dir() -> Path | None (no arguments; active project only)
  - app.read_json_safe(path) -> dict | None
  - app.queue_dir_for_project_label is NOT used; named projects resolve via
    registry pipelineDir / 'queue', mirroring app._queue_dir_for_project_label.
"""
from pathlib import Path

ACTIVE = "active"
ALL = "all"

# Dismissal counters for GET /api/queue. Defined ONLY in this module.
queue_filter_stats = {}

# Queue state directories scanned for task JSON files.
_STATE_DIRS = (
    "pending",
    "review",
    "approved",
    "blocked",
    "done",
    "needs-clarification",
    "awaiting-confirm",
    "coordinating",
)


def _registry():
    from app import read_project_registry

    return [e for e in read_project_registry() if isinstance(e, dict)]


def parse_project_param(value):
    """Return 'active', 'all', or a known project slug (registry label).

    None or blank -> 'active'. Unknown slug -> ValueError (the handler maps it to HTTP 400).
    """
    if value is None:
        return ACTIVE
    v = str(value).strip()
    if v == "":
        return ACTIVE
    if v in (ACTIVE, ALL):
        return v
    labels = {e.get("label") for e in _registry() if e.get("label")}
    if v in labels:
        return v
    raise ValueError(f"unknown project: {v}")


def _queue_dir_in(reg, project_param):
    """queue/ directory for a registered slug within an already-read registry list."""
    for e in reg:
        if e.get("label") == project_param and e.get("pipelineDir"):
            q = Path(e["pipelineDir"]) / "queue"
            if q.is_dir():
                return q
            return None
    return None


def _queue_dir_for(project_param):
    """queue/ directory for 'active' or a registered slug, or None if unavailable."""
    if project_param == ACTIVE:
        from app import queue_dir

        return queue_dir()
    return _queue_dir_in(_registry(), project_param)


def _pieces_in(qdir, label):
    """Read every task JSON under the queue state dirs of qdir, tagged with label.

    Each piece carries id, title, state (the queue dir it sits in), dependsOn
    (raw dependency ids from the task file), and project.
    """
    from app import read_json_safe

    out = []
    if qdir is None:
        return out
    for state in _STATE_DIRS:
        d = qdir / state
        if not d.is_dir():
            continue
        for f in sorted(d.glob("*.json")):
            data = read_json_safe(f)
            if not isinstance(data, dict):
                continue
            deps = data.get("dependsOn") or []
            out.append({
                "id": data.get("id", f.stem),
                "title": data.get("title"),
                "state": state,
                "dependsOn": list(deps) if isinstance(deps, (list, tuple)) else [],
                "project": label,
                "premiumPriority": data.get("premiumPriority") is True,
                "ncTriageDecision": data.get("ncTriageDecision"),
                "ncTriageReviewedAt": data.get("ncTriageReviewedAt"),
                "ncOwnerAskedAt": data.get("ncOwnerAskedAt"),
                "ncOwnerAskState": data.get("ncOwnerAskState"),
            })
    return out


def _all_pieces(reg):
    """Pieces for every labelled registry entry, reading each queue folder at most once.

    Entries that share a label share one parsed result; the pieces are still listed
    once per registry entry, exactly as the per-entry loop always produced them.
    """
    parsed = {}
    pieces = []
    for e in reg:
        label = e.get("label")
        if not label:
            continue
        if label not in parsed:
            parsed[label] = _pieces_in(_queue_dir_in(reg, label), label)
        pieces += parsed[label]
    return pieces


def collect_pieces(project_param):
    """Pieces for 'active', one slug, or 'all'. Every piece gets a 'project' badge.

    'all' aggregates every registered project; 'active' and a slug read only that
    project's queue via queue_dir() / the registry pipelineDir.
    """
    if project_param == ALL:
        return _all_pieces(_registry())
    return _pieces_in(_queue_dir_for(project_param), project_param)


def resolve_depends_on(piece, full_store):
    """Resolve piece's dependsOn against the FULL unfiltered store.

    full_store must be the unfiltered list from collect_pieces('all'), never a
    filtered subset. Returns [{taskId, state, project}] with None for any field
    whose dependency is absent from full_store.
    """
    by_id = {p.get("id"): p for p in full_store if isinstance(p, dict)}
    return _resolve(piece, by_id)


def _resolve(piece, by_id):
    out = []
    for dep in piece.get("dependsOn") or []:
        d = by_id.get(dep)
        out.append({
            "taskId": dep,
            "state": d.get("state") if d else None,
            "project": d.get("project") if d else None,
        })
    return out


def _bump_stat(key):
    queue_filter_stats[key] = queue_filter_stats.get(key, 0) + 1


_STUCK_STATES = ('blocked', 'needs-clarification')


def _waiting_counts(full, ids=None):
    '''Map each task id to how many distinct tasks transitively depend on it.

    Built from dependsOn across the FULL store. Computed when a request arrives
    (queue_response); no timer, poll or watcher. A visited set makes cycles terminate.
    When ids is given, only those ids are walked (the reverse index is still built
    from the FULL store).
    '''
    reverse = {}
    for p in full:
        if not isinstance(p, dict):
            continue
        for dep in p.get('dependsOn') or []:
            reverse.setdefault(dep, set()).add(p.get('id'))
    if ids is None:
        ids = [p.get('id') for p in full if isinstance(p, dict)]
    counts = {}
    for tid in ids:
        if tid in counts:
            continue
        seen = {tid}
        stack = [tid]
        while stack:
            for dependent in reverse.get(stack.pop(), ()):
                if dependent not in seen:
                    seen.add(dependent)
                    stack.append(dependent)
        counts[tid] = len(seen) - 1
    return counts


def _sort_stuck_rows(rows, counts):
    '''Attach waitingCount to blocked/needs-clarification rows and order them by it.

    Highest count first, id ascending as the tie-break. Stuck rows take the slots
    they already held; every other row keeps its keys and position.
    '''
    slots = [i for i, r in enumerate(rows) if r.get('state') in _STUCK_STATES]
    for i in slots:
        rows[i]['waitingCount'] = counts.get(rows[i]['id'], 0)
    ordered = sorted((rows[i] for i in slots), key=lambda r: (-r['waitingCount'], str(r['id'])))
    for i, row in zip(slots, ordered):
        rows[i] = row
    return rows


# Rows for GET /api/queue: [{id, title, state, project, dependsOn}].
# Stuck rows (blocked, needs-clarification) also carry waitingCount, sorted descending.
# Dependencies resolve against the FULL store (all registered projects plus the active
# queue), built BEFORE the project filter, so a cross-project dependency still resolves.
# Each queue folder is read at most once per call; the registry is read once.
def queue_response(project_param):
    reg = _registry()
    full = _all_pieces(reg)
    seen = {p.get('id') for p in full}
    for p in _pieces_in(_queue_dir_for(ACTIVE), ACTIVE):
        if p.get('id') not in seen:
            seen.add(p.get('id'))
            full.append(p)
    by_id = {p.get('id'): p for p in full if isinstance(p, dict)}
    rows = []
    for piece in full:
        if project_param != ALL and piece.get('project') != project_param:
            _bump_stat('excluded_by_project:' + str(piece.get('project')))
            continue
        deps = _resolve(piece, by_id)
        for dep in deps:
            if dep['state'] is None:
                _bump_stat('unresolved_dependency')
        rows.append({
            'id': piece.get('id'),
            'title': piece.get('title'),
            'state': piece.get('state'),
            'project': piece.get('project'),
            'dependsOn': deps,
            'premiumPriority': piece.get('premiumPriority') is True,
            'ncTriageDecision': piece.get('ncTriageDecision'),
            'ncTriageReviewedAt': piece.get('ncTriageReviewedAt'),
            'ncOwnerAskedAt': piece.get('ncOwnerAskedAt'),
            'ncOwnerAskState': piece.get('ncOwnerAskState'),
        })
    stuck_ids = [r['id'] for r in rows if r['state'] in _STUCK_STATES]
    return _sort_stuck_rows(rows, _waiting_counts(full, stuck_ids))
