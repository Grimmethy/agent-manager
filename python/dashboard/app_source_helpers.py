import json
from app_settings_helpers import QUEUE_STATES, logger


def _resolve_source_name(data: dict) -> str | None:
    """Mirrors src/task-source-registry.js's resolveSourceName() exactly -- most sources
    register under the same name as task.source, but three built-ins don't: adhoc tasks
    carry domain:'adhoc'/source:'manual', secondbrain tasks carry domain:'secondbrain'
    (source:'inbox'), and deadcode_triage was renamed to unused_export post-launch. Without
    this, every real adhoc task (a real, common, human-originated task type) would show up
    under an "(unregistered)" bucket labeled "manual" instead of the adhoc node on the map
    -- confirmed live building this: exactly that happened on the first real test.

    A file that parses as JSON but is not an object (a list or scalar -- a partial write, a
    stray payload) has no fields to read; it resolves to None, which callers bucket under
    "(unknown)" (change_review AC-77: it used to raise AttributeError and 500 /api/pipeline-map)."""
    if not isinstance(data, dict):
        return None
    domain = data.get("domain")
    source = data.get("source")
    if domain == "adhoc" or source == "manual":
        return "adhoc"
    if domain == "secondbrain":
        return "secondbrain"
    if source == "deadcode_triage":
        return "unused_export"
    return source


def _pipeline_live_counts(qdir) -> dict:
    """{source: {state: count}} across every in-flight queue state -- deliberately excludes
    done/ (thousands of historical records -- see queue_dir()'s own caller sites for the
    3700+ count confirmed live 2026-08-25) since the Pipeline Map tab shows the pipeline IN
    MOTION, not lifetime volume (that's what the Job List tab's timesPerformed counter is
    for). 'drafting' mirrors _task_state_index's own per-worker-subfolder-plus-legacy-flat
    handling. A task file with no readable/parseable `source` field (corrupt, mid-write, or
    predates this field existing) is bucketed under "(unknown)" rather than silently
    dropped or crashing the whole tab over one bad file."""
    counts: dict = {}
    if not qdir:
        return counts

    def bump(source, state):
        counts.setdefault(source or "(unknown)", {}).setdefault(state, 0)
        counts[source or "(unknown)"][state] += 1

    for state in QUEUE_STATES:
        if state == "done":
            continue
        state_dir = qdir / state
        if not state_dir.is_dir():
            continue
        for f in state_dir.glob("*.json"):
            try:
                data = json.loads(f.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as exc:
                logger.warning("Failed to read/parse queue state file %s: %s", f, exc)
                bump(None, state)
                continue
            bump(_resolve_source_name(data), state)

    drafting_root = qdir / "drafting"
    if drafting_root.is_dir():
        drafting_files = list(drafting_root.glob("*.json"))
        for sub in drafting_root.iterdir():
            if sub.is_dir():
                drafting_files.extend(sub.glob("*.json"))
        for f in drafting_files:
            try:
                data = json.loads(f.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as exc:
                logger.warning("Failed to read/parse drafting file %s: %s", f, exc)
                bump(None, "drafting")
                continue
            bump(_resolve_source_name(data), "drafting")

    return counts


def _job_log_task_dirs(qdir):
    """Every location a task JSON can sit -- same set _task_state_index walks -- yielded as
    (state_label, dir_path) so a per-source history sweep sees in-flight, done, and
    archived runs alike."""
    for state in QUEUE_STATES:
        yield state, qdir / state
    yield "adhoc", qdir / "adhoc"
    drafting_root = qdir / "drafting"
    if drafting_root.is_dir():
        for sub in sorted(drafting_root.iterdir()):
            if sub.is_dir():
                yield "drafting", sub
        yield "drafting", drafting_root  # legacy: no per-worker subfolder
    yield "archived", qdir / "done" / "_archived_no_action"
    dated_archive_root = qdir / "done" / "_archived"
    if dated_archive_root.is_dir():
        for month_dir in sorted(dated_archive_root.iterdir(), reverse=True):
            if month_dir.is_dir():
                yield "archived", month_dir


def _job_log_row_when(data: dict):
    hist = data.get("history") or []
    last_at = hist[-1].get("at") if hist and isinstance(hist[-1], dict) else None
    return data.get("updatedAt") or last_at or data.get("createdAt") or ""


def _job_log_outcome(data: dict) -> str:
    # Same signal priority as the Discovery tab's runRows / _adhoc_task_excerpt.
    if data.get("blockedReason"):
        return str(data["blockedReason"])[:200]
    if data.get("doneMarker"):
        return str(data["doneMarker"])
    if data.get("implementResponse"):
        return "draft written"
    if data.get("planResponse"):
        return "plan written"
    return ""


