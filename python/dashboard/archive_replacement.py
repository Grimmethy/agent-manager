"""Pure helpers for task replacement (step 1 of 3).

Consumed by:
  - Step 2 (python/dashboard/routes/critical_state.py::replace_critical_entry)
    calls move_critical_slot from replace_critical_entry.
  - Step 3 (python/dashboard/routes/task.py::api_task_archive) imports
    repoint_depends_on, find_replacement_problem, and write_json_atomic from
    the archive route handler. The archive request body key is
    ``replacementId``.

Nothing in this module touches the live queue; every function takes its inputs
and returns its outputs. Tests live in python/dashboard/tests/test_task_archive_replacement.py
and use temp folders only so they cannot reach the real queue.
"""
from __future__ import annotations

import json
import os
import tempfile
from typing import Any


def repoint_depends_on(record: dict, old_id: str, new_id: str) -> tuple[dict, bool]:
    """Replace ``old_id`` with ``new_id`` in ``record['dependsOn']``.

    Matches the exact string only (never a prefix or title). Drops duplicate
    ``new_id`` entries, keeping the first occurrence and leaving all other
    entries in their original order. Returns the (possibly modified) record
    and ``True`` when the old id was present; returns the original record and
    ``False`` when the old id is absent (no change).
    """
    if not isinstance(record, dict):
        return record, False
    deps = record.get("dependsOn")
    if not isinstance(deps, list):
        return record, False
    if old_id not in deps:
        return record, False
    seen: set[str] = set()
    out: list[str] = []
    for entry in deps:
        if entry == old_id:
            entry = new_id
        if entry in seen:
            continue
        seen.add(entry)
        out.append(entry)
    record["dependsOn"] = out
    return record, True


def move_critical_slot(entries: list, old_id: str, new_id: str) -> tuple[list, bool]:
    """Put ``new_id`` in ``old_id``'s slot of the critical list, keeping the
    original entry's ``setBy``.

    Each entry is a dict with ``id`` and ``setBy``. If ``old_id`` is absent,
    returns ``(entries, False)`` unchanged. If ``new_id`` is already present
    somewhere on the list, drops the old entry entirely (so the list keeps one
    ``new_id`` entry with its own ``setBy``) and returns ``(entries, True)``.
    Otherwise renames the old entry's ``id`` to ``new_id`` and returns
    ``(entries, True)``.
    """
    if not isinstance(entries, list):
        return entries, False
    if old_id not in (e.get("id") for e in entries):
        return entries, False
    new_ids = {e.get("id") for e in entries}
    if new_id in new_ids:
        return [e for e in entries if e.get("id") != old_id], True
    for entry in entries:
        if entry.get("id") == old_id:
            entry["id"] = new_id
            break
    return entries, True


def find_replacement_problem(task_ids: set[str], new_id: str) -> str | None:
    """Return an error text when ``new_id`` is not in ``task_ids``, else ``None``.

    Used by the archive route to refuse a replacement that names no live task.
    """
    if new_id not in task_ids:
        return f"replacement id '{new_id}' is not in the queue"
    return None


def write_json_atomic(path: str, data: Any) -> None:
    """Write ``data`` as JSON to ``path`` atomically via a temp file in the
    same directory.

    On any failure the temp file is removed and the exception is re-raised so
    the caller can react (e.g. the archive route raises).
    """
    dir_name = os.path.dirname(os.path.abspath(path)) or "."
    fd = None
    tmp_path = None
    try:
        fd, tmp_path = tempfile.mkstemp(dir=dir_name, suffix=".tmp", prefix=".archive_replacement_")
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2, ensure_ascii=False)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, path)
        tmp_path = None  # success: do not delete below
    finally:
        if tmp_path is not None:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
