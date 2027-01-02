"""The verdict store's file plumbing: the path, the write lock, the lenient and strict readers, and the atomic writer.

branch_verdicts.py is the only writer of the store and imports these names, so bv.<name> still resolves.
This module imports nothing from branch_verdicts.py.
"""
import fcntl
import json
import logging
import os
import tempfile
from pathlib import Path

logger = logging.getLogger(__name__)

STORE_NAME = "branch-verdicts.json"


class VerdictStoreCorruptError(RuntimeError):
    """Raised when the verdict store exists but cannot be parsed as JSON. The file is left byte-identical."""
    code = "verdict_store_corrupt"


def _store_path(queue_dir):
    return Path(queue_dir) / STORE_NAME


def load_verdicts(queue_dir):
    """{branch: {sha: record}}. A missing or unreadable store is an empty one, never an error."""
    if not queue_dir:
        return {}
    try:
        data = json.loads(_store_path(queue_dir).read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        logger.warning("verdict store unreadable at %s: %s; returning {}", _store_path(queue_dir), exc)
        return {}
    return data if isinstance(data, dict) else {}


def _lock_path(queue_dir):
    """Path to the flock file placed beside the store. Same directory so a rename across
    filesystems cannot split them; the lock file is never read for content, only held open."""
    return Path(queue_dir) / (STORE_NAME + ".lock")


def _with_store_lock(queue_dir):
    """Context manager: hold an exclusive flock on the lock file beside the store.

    The lock is process-wide (fcntl.flock) so other processes are also held. The kernel
    releases it automatically if the holder dies, so a stuck writer cannot block forever.
    """
    lock_path = _lock_path(queue_dir)
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    lock_fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o644)

    class _Lock:
        def __enter__(self2):
            fcntl.flock(lock_fd, fcntl.LOCK_EX)
            return self2

        def __exit__(self2, *args):
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_UN)
            finally:
                os.close(lock_fd)

    return _Lock()


def _read_verdicts_strict(queue_dir):
    """Read the store for a writer. Raises VerdictStoreCorruptError if the file exists but cannot be
    parsed as a JSON object. Returns {} only when the file does not exist yet. Never modifies the file."""
    store_path = _store_path(queue_dir)
    if not store_path.exists():
        return {}
    try:
        data = json.loads(store_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise VerdictStoreCorruptError(f"{STORE_NAME} is unreadable or corrupt: {exc}") from exc
    if not isinstance(data, dict):
        raise VerdictStoreCorruptError(f"{STORE_NAME} is not a JSON object (got {type(data).__name__})")
    return data


def _atomic_write_json(path, data):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=path.name + ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, indent=2)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _save_verdicts(queue_dir, verdicts):
    """Write the verdicts dict to the store. Callers outside this module go through _apply_verdicts_change."""
    _atomic_write_json(_store_path(queue_dir), verdicts)


def _apply_verdicts_change(queue_dir, modify_fn, after_write=None):
    """Read-modify-write the store under an exclusive flock.

    modify_fn(verdicts) mutates the dict in place and returns True only when it changed something.
    The file is written only then, so a refused or empty change leaves the file and its time alone.
    after_write(verdicts), when given, re-reads the file under the same lock after the write; it may raise.
    Returns True when the file was written. Raises VerdictStoreCorruptError if the store exists but cannot be parsed.
    """
    with _with_store_lock(queue_dir):
        verdicts = _read_verdicts_strict(queue_dir)
        if not modify_fn(verdicts):
            return False
        _save_verdicts(queue_dir, verdicts)
        if after_write is not None:
            after_write(_read_verdicts_strict(queue_dir))
        return True


# Person sources beat automatic ones. Kept here (not imported from branch_verdicts.py, which imports this module).
_HUMAN_SOURCES = ("chat", "manual")
_AUTOMATIC_SOURCES = ("deterministic", "worker")


def _check_verdict_record(branch, sha, rec):
    """Raise ValueError naming the branch and sha when a record cannot take part in a merge."""
    if not isinstance(rec, dict):
        raise ValueError(f"verdict record for {branch} @ {sha} is not an object")
    if "verdict" not in rec:
        raise ValueError(f"verdict record for {branch} @ {sha} has no verdict")
    if rec.get("source") not in _HUMAN_SOURCES + _AUTOMATIC_SOURCES:
        raise ValueError(f"verdict record for {branch} @ {sha} has unknown source {rec.get('source')!r}")
    when = rec.get("verifiedAt")
    if not isinstance(when, str) or not when:
        raise ValueError(f"verdict record for {branch} @ {sha} has no verifiedAt")


def _verdict_rank(rec):
    """Person beats automatic; among equals the later verifiedAt wins."""
    return (rec["source"] in _HUMAN_SOURCES, rec["verifiedAt"])


def merge_verdict_records(live, pipeline):
    """Merge two {branch: {sha: record}} stores. Returns (merged, conflict_count).

    For a sha in both, the winner is the person's record if one side is a person's, else the later verifiedAt;
    on a full tie the live record is kept. conflict_count counts shas present in both whose records differ.
    Pure: neither input is mutated, and no file is read or written. Malformed records raise ValueError.
    """
    merged, conflicts = {}, 0
    for branch in sorted(set(live) | set(pipeline)):
        a = live.get(branch) or {}
        b = pipeline.get(branch) or {}
        if not isinstance(a, dict) or not isinstance(b, dict):
            raise ValueError(f"verdicts for {branch} are not an object")
        out = {}
        for sha in sorted(set(a) | set(b)):
            ra, rb = a.get(sha), b.get(sha)
            if ra is not None:
                _check_verdict_record(branch, sha, ra)
            if rb is not None:
                _check_verdict_record(branch, sha, rb)
            if ra is None:
                out[sha] = dict(rb)
            elif rb is None:
                out[sha] = dict(ra)
            else:
                if ra != rb:
                    conflicts += 1
                out[sha] = dict(rb if _verdict_rank(rb) > _verdict_rank(ra) else ra)
        if out:
            merged[branch] = out
    return merged, conflicts
