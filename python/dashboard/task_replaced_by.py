"""Reverse lookup for the `replaces` field: which tasks name a given task as the one they replace.

Each task is a standalone <id>.json in a queue folder, and a filed replacement carries a top-level
`replaces` array. This scans the whole queue dir (every state folder and every done/_archived* folder)
so the old task can show 'Replaced by' whichever folder the replacement sits in.
"""
import json
import os
from pathlib import Path


def replaced_by_for(qdir, task_id):
    """Return [{id, state, merged}] for every task whose `replaces` list contains task_id.

    state is the first folder under qdir the record sits in; merged is True when that state is done.
    A missing or unreadable file is skipped, and a missing queue dir gives [].
    """
    if not qdir or not task_id:
        return []
    base = Path(qdir)
    if not base.is_dir():
        return []
    out = []
    for dirpath, _dirs, files in os.walk(base):
        for name in files:
            if not name.endswith(".json") or name == f"{task_id}.json":
                continue
            p = Path(dirpath, name)
            try:
                data = json.loads(p.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if not isinstance(data, dict):
                continue
            reps = data.get("replaces")
            if not isinstance(reps, list) or task_id not in reps:
                continue
            rel = p.relative_to(base).parts
            state = rel[0] if rel else ""
            out.append({"id": str(data.get("id") or name[:-5]), "state": state, "merged": state == "done"})
    out.sort(key=lambda r: r["id"])
    return out
