"""Pure dedup rule for Needs Clarification rows.

Key is (task_id, normalize(openQuestions)). normalize only trims, collapses
whitespace and lowercases; it never removes words, digits or punctuation.
Rows with a missing task_id or empty openQuestions are always kept.
No I/O, no timers, no module-level state.
"""
import re
from typing import Any


def normalize(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    stripped = value.strip()
    if not stripped:
        return ""
    return re.sub(r"\s+", " ", stripped).lower()


def _copy_kept(row: dict) -> dict:
    kept = dict(row)
    kept["hiddenRepeats"] = 0
    kept["suppressedRowIds"] = []
    return kept


def dedup_needs_clarification(rows: list[dict]) -> list[dict]:
    kept: list[dict] = []
    index_by_key: dict = {}
    for position, row in enumerate(rows):
        task_id = row.get("task_id")
        text = normalize(row.get("openQuestions"))
        if task_id is None or not text:
            kept.append(_copy_kept(row))
            continue
        key = (task_id, text)
        if key not in index_by_key:
            index_by_key[key] = len(kept)
            kept.append(_copy_kept(row))
            continue
        target = kept[index_by_key[key]]
        target["hiddenRepeats"] += 1
        suppressed_id = row.get("id", position)
        target["suppressedRowIds"].append(suppressed_id)
    return kept


def gather_needs_clarification(projects, read_rows) -> dict:
    """Needs Clarification rows from every project, deduplicated together.

    read_rows(project) returns the project's rows as dicts. A project whose read raises,
    or returns something that is not a list of dicts, is listed by name (exception class
    name only, never its message or row content) in projectErrors; the others still return.
    """
    project_errors: list[dict] = []
    all_rows: list[dict] = []
    for project in projects:
        try:
            rows = read_rows(project)
        except Exception as exc:
            project_errors.append({"project": project, "error": type(exc).__name__})
            continue
        if not isinstance(rows, list) or not all(isinstance(r, dict) for r in rows):
            project_errors.append({"project": project, "error": "NotARowList"})
            continue
        all_rows.extend(rows)
    return {"items": dedup_needs_clarification(all_rows), "projectErrors": project_errors}
