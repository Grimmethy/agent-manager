"""Keep a re-filed task's dependents waiting for the re-filed work (2026-12-08, friction agent-manager ...-1796744650111).

An archived record counts as a satisfied dependency once it is stamped 'abandoned'. That is right for a plain give-up, but wrong when the work was
RE-FILED under a new id: the hub worker retires a stuck hub with the reason 'hub worker: goal re-filed as <new id>; ...' (agent-manager-pipeline-ops
src/hub-execute.js), and a hand carry's lane record is archived with 'replaced by <carry id>'. Seen 2026-12-08: FF-13 and FF-14 named the retired
FF-12 hub id in dependsOn, were released at once, and drafted against code that did not exist yet.

move_dependents() rewrites each open dependent's dependsOn from the retired id(s) to the id(s) the reason names, with a history line
'dependency moved to re-filed <id>', through edit_depends_on() -- the same edit POST /api/task-anywhere/<id>/depends-on makes. A reason that names no
re-file keeps today's rule (nothing moves). Standard library only.
"""
from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from pathlib import Path

# A task id as the pipeline writes it: an adhoc task (adhoc-<words>-<13 digits>) or a hub piece (HUB0123-02-<words>).
TASK_ID = r"(?:adhoc-[a-z0-9][a-z0-9-]*-\d{13}|HUB\d{3,}-\d{2}[a-z0-9-]*)"
# Only the ids written straight after the phrase count (a list joined by commas, 'and' or '+'); other ids later in the reason (a stuck piece the
# decision names, say) are not re-files.
_REFILE_RE = re.compile(r"(?:re-filed as|replaced by)\s+(" + TASK_ID + r"(?:\s*(?:,|\band\b|\+)\s*" + TASK_ID + r")*)")
_ID_RE = re.compile(TASK_ID)

# Where a dependent that has not started (or is waiting) can sit. Records in flight (drafting, review, approved) are left alone: their dependency
# was already judged satisfied when they were claimed.
OPEN_STATES = ("adhoc", "derived", "pending", "needs-clarification", "blocked", "awaiting-confirm", "coordinating")


def refiled_ids(reason, own_ids=()) -> list[str]:
    """The ids a reason says the work was re-filed as / replaced by, in order, without repeats and without own_ids. [] when it names no re-file."""
    out: list[str] = []
    for m in _REFILE_RE.finditer(str(reason or "")):
        for tid in _ID_RE.findall(m.group(1)):
            if tid not in own_ids and tid not in out:
                out.append(tid)
    return out


_CROSS_RE = re.compile(r"(?:replaced by|re-filed as)\s+(" + TASK_ID + r")\s+in\s+([A-Za-z0-9][A-Za-z0-9._-]*)")


def cross_project_refiles(reason, own_ids=()) -> list[tuple[str, str]]:
    """(repo, task id) for each 'replaced by <id> in <repo>' / 're-filed as <id> in <repo>' the reason names, in order, without repeats or own_ids."""
    out: list[tuple[str, str]] = []
    for m in _CROSS_RE.finditer(str(reason or "")):
        tid, repo = m.group(1), m.group(2)
        if tid not in own_ids and (repo, tid) not in out:
            out.append((repo, tid))
    return out


def held_on(data) -> list[str]:
    """The qualified '<repo>/<TASK_ID>' entries in a record's dependsOn: dependencies held for a re-file in another project."""
    deps = data.get("dependsOn") if isinstance(data, dict) else None
    return [d for d in deps if isinstance(d, str) and "/" in d] if isinstance(deps, list) else []


def edit_depends_on(path: Path, data: dict, remove=(), add=(), detail: str | None = None) -> list:
    """Remove then add task ids in a record's dependsOn (no repeats, never its own id), append one advisory history line, write the file.
    The single edit both the /depends-on route and move_dependents use. Returns the new dependsOn list."""
    own = data.get("id") or path.stem
    deps = data.get("dependsOn")
    deps = list(deps) if isinstance(deps, list) else []
    deps = [d for d in deps if d not in set(remove)]
    for tid in add:
        if tid != own and tid not in deps:
            deps.append(tid)
    data["dependsOn"] = deps
    data.setdefault("history", []).append({"stage": "advisory", "at": datetime.now(timezone.utc).isoformat(), "detail": detail or "dependsOn edited"})
    path.write_text(json.dumps(data, indent=2), encoding="utf-8")
    return deps


def _exists(qdir: Path, tid: str) -> bool:
    """The re-filed task must be a real record in this queue (any folder, done included): a misspelled id must not rewrite anything."""
    if any(qdir.glob(f"*/{tid}.json")) or any(qdir.glob(f"*/*/{tid}.json")):
        return True
    return False


def open_dependents(qdir: Path, task_id: str) -> list[str]:
    """The ids of the open records (OPEN_STATES) of this queue whose dependsOn names task_id, sorted. A file that does not mention the id at all is not parsed; an unreadable one is skipped."""
    found: list[str] = []
    for state in OPEN_STATES:
        for f in sorted((qdir / state).glob("*.json")) if (qdir / state).is_dir() else []:
            if f.stem == task_id:
                continue
            try:
                text = f.read_text(encoding="utf-8")
                if task_id not in text:
                    continue
                data = json.loads(text)
            except (OSError, ValueError):
                continue
            deps = data.get("dependsOn") if isinstance(data, dict) else None
            if isinstance(deps, list) and task_id in deps:
                found.append(str(data.get("id") or f.stem))
    return sorted(set(found))


def move_dependents(qdir: Path, old_ids, reason) -> dict:
    """Point every open dependent of old_ids at the task(s) the reason names as the re-file. Returns {'to': [ids], 'moved': {task id: new dependsOn}, 'held': {dependent id: [qualified entries]},
    'skipped': why or None}. Nothing moves when the reason names no re-file or none of its ids is a record in this queue."""
    old = [t for t in old_ids if t]
    new = [t for t in refiled_ids(reason, old) if _exists(qdir, t)]
    holds = [(repo, tid) for repo, tid in cross_project_refiles(reason, old) if not _exists(qdir, tid)]
    entries = [f"{repo}/{tid}" for repo, tid in holds]
    if not new and not entries:
        return {"to": [], "moved": {}, "held": {}, "skipped": "the reason names no re-filed task in this queue"}
    moved = {}
    held = {}
    for state in OPEN_STATES:
        d = qdir / state
        if not d.is_dir():
            continue
        for f in sorted(d.glob("*.json")):
            try:
                data = json.loads(f.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            deps = data.get("dependsOn") if isinstance(data, dict) else None
            if not isinstance(deps, list) or not any(o in deps for o in old):
                continue
            own = data.get("id") or f.stem
            if own in new:                       # the re-filed task itself never waits on itself (cycle-safe)
                moved[own] = edit_depends_on(f, data, remove=old, add=(), detail="dependency on the retired " + ", ".join(o for o in old if o in deps) + " dropped (this task is its re-file)")
                continue
            if new:
                moved[own] = edit_depends_on(f, data, remove=old, add=new, detail="dependency moved to re-filed " + ", ".join(new))
            if entries:
                edit_depends_on(f, data, remove=old, add=entries, detail="dependency held for " + ", ".join(entries) + " (re-filed in another project)")
                held[own] = list(entries)
    return {"to": new, "moved": moved, "held": held, "skipped": None}
