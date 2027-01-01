"""Re-point the Prerequisite line of unstarted dependents after a file moves.

Foundation only: nothing calls this yet. A later step wires it to the amend path.
Queue layout assumed: <queue_root>/queue/<state>/<task id>.json, the same layout
src/apply-adhoc-diff.js uses (pipelineDir/queue/adhoc/<id>.json).
"""
import fcntl
import json
import logging
import os
import re
import tempfile
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

log = logging.getLogger("prerequisite-repoint")

UNSTARTED_STATES = ("pending", "adhoc")
CLAIM_LOCK_NAME = ".claim.lock"
REPOINTED = "prerequisite-repointed"
UNMATCHED = "prerequisite-unmatched"

# The three forms written by prerequisiteLine() in src/apply-adhoc-diff.js.
_PREREQ_LINE_RE = re.compile(
    r"^Prerequisite: (?P<file>[^\s;]+)"
    r"(?P<tail> exports \w+|; export not found in the file, read it to find the function)$"
)
_PREREQ_FILE_RE = re.compile(r"^Prerequisite: ([^\s;]+)")


def _declared_files(files_line):
    text = str(files_line or "").strip()
    if text.lower().startswith("files:"):
        text = text[len("files:"):]
    return [p.strip() for p in text.split(",") if p.strip()]


def moved_files(old_files_line, new_files_line):
    """Map each declared file that disappeared to its new path.

    A removed path pairs with an added path that has the same basename. When exactly
    one path was removed and one added, they pair regardless of name. Unpaired removals
    are left out, since no new path can be named for them.
    """
    old = _declared_files(old_files_line)
    new = _declared_files(new_files_line)
    gone = [p for p in old if p not in new]
    added = [p for p in new if p not in old]
    moved = {}
    for path in gone:
        match = next((a for a in added if os.path.basename(a) == os.path.basename(path)), None)
        if match is None and len(gone) == 1 and len(added) == 1:
            match = added[0]
        if match is not None:
            moved[path] = match
            added.remove(match)
    return moved


@contextmanager
def _claim_locked(queue_root):
    fd = os.open(queue_root / CLAIM_LOCK_NAME, os.O_RDWR | os.O_CREAT, 0o644)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


def _write_atomic(path, record):
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=path.name + ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(record, fh, indent=2)
            fh.write("\n")
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass
        raise


def _rewrite_text(raw, moved, amended_task_id, now):
    """Return (new_text, events, rewrote, unmatched) for the Prerequisite lines naming a moved file."""
    out = []
    events = []
    rewrote = False
    unmatched = False
    for line in str(raw or "").split("\n"):
        head = _PREREQ_FILE_RE.match(line)
        if not head or head.group(1) not in moved:
            out.append(line)
            continue
        old_path = head.group(1)
        full = _PREREQ_LINE_RE.match(line)
        if not full:
            unmatched = True
            events.append({
                "stage": UNMATCHED, "at": now, "detail": f"prerequisite names moved file {old_path} but its line does not match the expected format",
                "amendedTaskId": amended_task_id, "oldPath": old_path, "oldPrerequisiteLine": line,
            })
            out.append(line)
            continue
        new_path = moved[old_path]
        new_line = f"Prerequisite: {new_path}{full.group('tail')}"
        rewrote = True
        events.append({
            "stage": REPOINTED, "at": now, "detail": f"prerequisite re-pointed from {old_path} to {new_path}",
            "amendedTaskId": amended_task_id, "oldPath": old_path, "newPath": new_path, "oldPrerequisiteLine": line,
        })
        out.append(new_line)
    return "\n".join(out), events, rewrote, unmatched


def _repoint_one(queue_root, path, amended_task_id, moved):
    """Return 'rewritten', 'unmatched', 'skipped', or None when the record is not a candidate."""
    with _claim_locked(queue_root):
        record = json.loads(path.read_text(encoding="utf-8"))
        prompt = record.get("promptContext") or {}
        raw = prompt.get("rawText", "")
        now = datetime.now(timezone.utc).isoformat()
        new_raw, events, rewrote, unmatched = _rewrite_text(raw, moved, amended_task_id, now)
        if not events:
            return None
        if record.get("claimedBy") or record.get("claimedAt"):
            return "skipped"
        prompt["rawText"] = new_raw
        record["promptContext"] = prompt
        record.setdefault("history", []).extend(events)
        _write_atomic(path, record)
    if rewrote:
        return "rewritten"
    return "unmatched" if unmatched else None


def repoint_dependents(queue_root, amended_task_id, moved):
    """Re-point unstarted dependents of moved files. Returns {rewritten, skipped, unmatched, failed} id lists."""
    root = Path(queue_root)
    result = {"rewritten": [], "skipped": [], "unmatched": [], "failed": []}
    if not moved:
        return result
    for state in UNSTARTED_STATES:
        folder = root / "queue" / state
        if not folder.is_dir():
            continue
        for path in sorted(folder.glob("*.json")):
            task_id = path.stem
            if task_id == amended_task_id:
                continue
            try:
                outcome = _repoint_one(root, path, amended_task_id, moved)
            except Exception:
                log.exception("prerequisite-repoint: %s failed", task_id)
                result["failed"].append(task_id)
                continue
            if outcome:
                result[outcome].append(task_id)
    return result
