"""Replacement marks for held branch rows (branch verdict 'hold').

A held row whose task has a recorded replacement that is merged gets row["replacedBy"] = [the merged end ids]. Only what is recorded counts:
the old record's `links` entries of kind 'replaced-by', confirmed by the successor's own `replaces` field or a 'replaces' link back to the old id.
Never a title match. The lookup reads only the records it is pointed at, by id (the old record and each recorded successor), so it never walks
or parses the done folders. It removes no row and writes nothing.

Any successor that is missing, unmerged, unconfirmed, cyclic or whose chain does not end merged leaves the row without replacedBy (it stays listed).
An unreadable record is logged and leaves the row unchanged.
"""

import json
import sys
from pathlib import Path

# The live folders a task record can sit in (the queue states; done is read separately below).
_LIVE_STATES = ("adhoc", "pending", "drafting", "review", "approved", "blocked", "needs-clarification", "awaiting-confirm", "coordinating")


def _find_live_task_file(qdir, task_id):
    """The file of a live task by id, or None. Local so this module never imports flask (app_catalog_helpers does)."""
    qdir = Path(qdir)
    for state in _LIVE_STATES:
        p = qdir / state / f"{task_id}.json"
        if p.is_file():
            return p
    return None


class _Unresolved(Exception):
    """A replacement that cannot be confirmed as merged. The row stays listed."""


def _read_record(qdir, task_id):
    """The record of one task, by id: live folders first, then done/<id>.json. A missing record raises _Unresolved; an unreadable one raises its own error."""
    path = _find_live_task_file(Path(qdir), task_id)
    if path is None:
        done = Path(qdir) / "done" / f"{task_id}.json"
        if done.is_file():
            path = done
    if path is None:
        raise _Unresolved(f"no record for {task_id}")
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise _Unresolved(f"record {task_id} is not an object")
    return data


def _links(data):
    links = data.get("links")
    return [l for l in links if isinstance(l, dict)] if isinstance(links, list) else []


def _successors(data):
    """Ids this record says replace it: its 'replaced-by' links."""
    out = []
    for l in _links(data):
        tid = l.get("taskId")
        if l.get("kind") == "replaced-by" and isinstance(tid, str) and tid.strip():
            out.append(tid.strip())
    return out


def _confirms(successor, old_id):
    """The successor's own record must say it replaces old_id: a 'replaces' field, or a 'replaces' link."""
    rep = successor.get("replaces")
    if isinstance(rep, list) and old_id in rep:
        return True
    return any(l.get("kind") == "replaces" and l.get("taskId") == old_id for l in _links(successor))


def _ends_from(qdir, task_id, data, stack):
    """The merged end ids of every successor chain of task_id. Raises _Unresolved if any chain is not confirmed, unmerged or cyclic."""
    succs = _successors(data)
    if not succs:
        raise _Unresolved(f"{task_id} has no recorded successor")
    out = []
    for s in succs:
        if s in stack:
            raise _Unresolved(f"cycle through {s}")
        sdata = _read_record(qdir, s)
        if not _confirms(sdata, task_id):
            raise _Unresolved(f"{s} does not record that it replaces {task_id}")
        if _successors(sdata):
            out.extend(_ends_from(qdir, s, sdata, stack | {s}))
        else:
            if not sdata.get("mergedAt"):
                raise _Unresolved(f"{s} is not merged")
            out.append(s)
    return out


def replacement_ids(qdir, task_id):
    """The merged end ids that replace task_id, or [] when there is no recorded replacement or any recorded one is not confirmed merged."""
    try:
        data = _read_record(qdir, task_id)
        ends = _ends_from(qdir, task_id, data, frozenset({task_id}))
    except _Unresolved:
        return []
    return list(dict.fromkeys(ends))


def _is_hold(row):
    verdict = row.get("verdict")
    if isinstance(verdict, dict):
        verdict = verdict.get("verdict")
    return verdict == "hold"


def mark_replaced_holds(qdir, branches):
    """Adds row['replacedBy'] to each held row whose task has a confirmed merged replacement. Changes no other row, removes none, writes nothing."""
    if not qdir:
        return branches
    for row in branches:
        if not _is_hold(row) or not row.get("taskId"):
            continue
        try:
            ids = replacement_ids(qdir, row["taskId"])
        except Exception as exc:  # noqa: BLE001 -- an unreadable record keeps the row listed
            print(f"[branches] replacement lookup for {row.get('taskId')} failed (row stays listed): {exc}", file=sys.stderr)
            continue
        if ids:
            row["replacedBy"] = ids
    return branches
