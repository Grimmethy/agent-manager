"""Pure Python search helpers for queue task lists.

This module is intentionally decoupled from Flask / the route layer -- it only
operates on plain dicts with ``id`` and ``title`` keys (the shape produced by
``queue_project_filter.collect_pieces`` and friends). The route branch imports
``task_matches`` from here and applies it before pagination.

Public API:
    match_task(task, terms) -> bool
        True when every term appears (case-insensitive) in ``task.id`` or
        ``task.title``.  Non-string fields are coerced with ``str()`` so the
        search never raises on a partially-formed task dict.

    filter_tasks(tasks, query) -> list
        Returns ``tasks`` unchanged for an empty/whitespace query; otherwise
        returns the tasks that pass ``match_task`` for the split terms.

    task_matches = filter_tasks
        Alias exported so the route branch can ``from queue_search import
        task_matches`` without caring about the underlying name.
"""


def match_task(task, terms):
    """Return True if every *terms* substring appears in task id or title.

    Comparison is case-insensitive.  ``task.id`` and ``task.title`` are
    converted to str when they are not already strings, so a partial dict
    never raises.  An empty *terms* list always matches.
    """
    if not terms:
        return True
    task_id = str(task.get("id", "") or "")
    task_title = str(task.get("title") or "")
    haystack = f"{task_id} {task_title}".lower()
    return all(term.lower() in haystack for term in terms)


def filter_tasks(tasks, query):
    """Return *tasks* filtered by *query*, or *tasks* unchanged for empty input.

    *query* is split on whitespace; every resulting token must match the task
    (see :func:`match_task`).  Whitespace-only queries are treated as empty.
    """
    if not query or not query.strip():
        return tasks
    terms = query.split()
    return [t for t in tasks if match_task(t, terms)]


# Alias the route branch imports: ``from queue_search import task_matches``.
task_matches = filter_tasks
