"""Cross-project task lookup.

Given a task_id and a list of registered projects, resolve which project
contains the task. The lookup order is:

1. If ``project_hint`` is provided, search that project's queue first.
2. Then fall back to the active project (the one whose queue_dir is in use).
3. Then search every other registered project in registration order.
4. Return ``None`` if the task is not found in any project.

The route layer (task_anywhere_1_more.py, work-log, etc.) is responsible
for converting the ``None`` result into a Flask 404. Keeping this module
Flask-free makes it testable without a Flask app context.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable


class ProjectScopeError(Exception):
    """Raised when a task is not found in any project queue.

    Has a ``code`` attribute set to 404 so route handlers can convert it
    to a Flask 404 response by checking ``e.code == 404``. Tests can
    catch it directly without a Flask app context.
    """

    code = 404
    description = "task not found in any queue state"

    def __init__(self, message: str):
        super().__init__(message)
        self.description = message


# TaskLocation is returned as a (data, found_state, project_label) tuple
# by resolve_task_across_projects for backward compatibility with route code.


def _find_task_in_project(
    task_id: str,
    repo_root: Path | str,
    pipeline_dir: Path | str | None,
    queue_dir: Path | None,
    read_json_safe: Any,
) -> tuple[dict[str, Any] | None, str]:
    """Search a single project's queue for ``task_id``.

    Returns ``(data, found_state)`` where ``data`` is None when not found.
    ``found_state`` is the queue state name (drafting, review, etc.) or
    ``adhoc``/``archived`` for non-standard locations.
    """
    if queue_dir is None:
        return None, ""

    # Try the standard queue states first (the common case).
    try:
        from app import QUEUE_STATES as _QUEUE_STATES
    except ImportError:
        # Fallback for testing without Flask installed.
        _QUEUE_STATES = ("drafting", "pending", "review", "blocked", "done", "needs-clarification", "awaiting-confirm", "coordinating", "approved", "adhoc")

    for state in _QUEUE_STATES:
        candidate = Path(queue_dir) / state / f"{task_id}.json"
        if candidate.exists():
            data = read_json_safe(candidate)
            if data:
                return data, state

    # Then adhoc / archived (job-log / recent-tasks rows can point there).
    adhoc = Path(queue_dir) / "adhoc" / f"{task_id}.json"
    if adhoc.exists():
        data = read_json_safe(adhoc)
        if data:
            return data, "adhoc"

    archived_no_action = (
        Path(queue_dir) / "done" / "_archived_no_action" / f"{task_id}.json"
    )
    if archived_no_action.exists():
        data = read_json_safe(archived_no_action)
        if data:
            return data, "archived"

    dated_root = Path(queue_dir) / "done" / "_archived"
    if dated_root.is_dir():
        for month_dir in sorted(dated_root.iterdir(), reverse=True):
            if not month_dir.is_dir():
                continue
            candidate = month_dir / f"{task_id}.json"
            if candidate.exists():
                data = read_json_safe(candidate)
                if data:
                    return data, "archived"

    return None, ""


def resolve_task_across_projects(
    task_id: str,
    project_hint: str | None,
    registered_projects: Iterable[dict[str, Any]],
    queue_dir: Path | None,
    read_json_safe: Any | None = None,
) -> TaskLocation:
    """Resolve ``task_id`` across all registered projects.

    Parameters
    ----------
    task_id:
        The task identifier to look up.
    project_hint:
        A project label to search first. May be ``None`` (no preference).
    registered_projects:
        An iterable of project dicts as returned by
        :func:`branch_projects.registered_projects`. Each dict should
        have ``label``, ``repoRoot``, ``pipelineDir`` (optional) keys.
    queue_dir:
        The active project's queue directory (a ``pathlib.Path`` or None).
    read_json_safe:
        The ``read_json_safe`` callable from ``app``. Defaults to the
        real one from ``app`` when not provided.

    Returns
    -------
    TaskLocation
        The project label, the queue state where the task was found,
        and the task data.

    Raises
    ------
    ProjectScopeError
        If ``project_hint`` is provided but does not match any registered
        project label.
    """
    if read_json_safe is None:
        try:
            from app import read_json_safe as _read
        except ImportError:
            # Fallback for testing without Flask installed.
            import json as _json

            def _read(p):  # type: ignore[no-redef]
                try:
                    with open(p) as f:
                        return _json.load(f)
                except (OSError, ValueError):
                    return None

        read_json_safe = _read

    projects = list(registered_projects)
    if not projects:
        # No projects registered at all -- fall back to the active queue only.
        if queue_dir is None:
            raise ProjectScopeError(
                f"task {task_id} not found in any queue state"
            )
        data, state = _find_task_in_project(
            task_id, "", "", queue_dir, read_json_safe
        )
        if data is None:
            raise ProjectScopeError(
                f"task {task_id} not found in any queue state"
            )
        return (data, state, "active")

    # Validate the hint first so we fail early on typos.
    if project_hint is not None:
        labels = {p.get("label") for p in projects}
        if project_hint not in labels:
            raise ProjectScopeError(
                f"project hint '{project_hint}' is not a registered project "
                f"(known: {sorted(labels)})"
            )

    # Build an ordered list of (project, state) to search.
    search_order: list[dict[str, Any]] = []
    if project_hint is not None:
        for p in projects:
            if p.get("label") == project_hint:
                search_order.append(p)
                break

    # Active project second (if not already first).
    active_real = os.path.realpath(
        queue_dir.parent.parent if queue_dir else ""
    )
    for p in projects:
        if p in search_order:
            continue
        p_real = os.path.realpath(p.get("repoRoot", ""))
        if p_real == active_real and queue_dir is not None:
            search_order.append(p)

    # Everything else.
    for p in projects:
        if p not in search_order:
            search_order.append(p)

    last_err: ProjectScopeError | None = None
    for p in search_order:
        qdir = _project_queue_dir(p, queue_dir)
        data, state = _find_task_in_project(
            task_id,
            p.get("repoRoot", ""),
            p.get("pipelineDir"),
            qdir,
            read_json_safe,
        )
        if data is not None:
            return (
                data,
                state,
                p.get("label", "unknown"),
            )
        last_err = ProjectScopeError(
            f"task {task_id} not found in project "
            f"'{p.get('label', 'unknown')}'"
        )

    if last_err is not None:
        raise last_err
    raise ProjectScopeError(f"task {task_id} not found in any queue state")


def _project_queue_dir(
    project: dict[str, Any], fallback_queue_dir: Path | None
) -> Path | None:
    """Return a queue dir for ``project``, falling back to the active one.

    A project's queue dir lives at ``<repoRoot>/queue`` (or the legacy
    ``<repoRoot>/agent-manager/queue``). If neither exists, fall back to
    the active project's queue dir so we still find tasks the active
    project knows about.
    """
    repo_root = project.get("repoRoot", "")
    if not repo_root:
        return fallback_queue_dir
    # Check the standard location first.
    candidate = Path(repo_root) / "queue"
    if candidate.is_dir():
        return candidate
    # Then the legacy location.
    candidate = Path(repo_root) / "agent-manager" / "queue"
    if candidate.is_dir():
        return candidate
    return fallback_queue_dir
