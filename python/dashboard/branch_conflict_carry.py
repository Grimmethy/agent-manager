"""Carry a branch's merge-conflict answer forward when the main branch moves without touching the branch's files.

Why (measured 2026-11-30): the Unmerged Branches list asks, for every unmerged branch, "would merging this conflict?" by creating a whole checkout and running a real merge
(app_branch_helpers._check_merge_conflict). The answer was cached under (main commit, branch commit), so EVERY merge to main threw every branch's answer away and each of over a
thousand branches got a fresh checkout. With 19 of those checks running at once the dashboard stopped answering in time: a merge call ran past 280 seconds, a verdict post timed out
at 60, and the merger managed about one merge in ten minutes. The more branches waited, the slower merging became.

The real check stays the source of truth. This module only decides when it must run again:
  - the branch was never checked, its tip moved, or the last check failed          -> run it
  - main moved and changed a file the branch changes (or a path above or below one) -> run it
  - main changed .gitattributes (merge drivers can change any answer)               -> run it
  - main moved and touched none of the branch's files                               -> the earlier answer still holds: a merge that was clean stays clean, and a conflict
                                                                                      keeps the same files, because nothing either side of it changed
One `git diff --name-only <old main> <new main>` serves every branch of the repo for that move; a branch's own file list is read once per tip.

Layout note: scripts/size-ratchet-check.js measures a top-level python def to the end of the FILE, so the helpers live in a small class and the entry point comes last.
"""
import json
import os
import threading
import time

import branch_git_memo

ATTRIBUTES = ".gitattributes"


class Carry:
    lock = threading.Lock()
    last = {}          # (repo, branch) -> {"head": sha, "base": sha, "result": dict}
    squashed = {}      # (repo, branch) -> {"head": sha, "base": sha, "value": bool, "files": [path]}: is the branch's content on main already (app._branch_content_state)
    main_moves = {}    # (repo, old base, new base) -> frozenset of paths, or None when unreadable
    branch_files = {}  # (repo, head) -> frozenset of paths, or None when unreadable
    counts = {"checked": 0, "carried": 0, "shared": 0}
    in_flight = {}     # (repo, branch, head, base) -> {"done": Event, "result": dict | None}: the real check that is running now
    FLIGHT_WAIT_S = 180
    MAX_MOVES = 64     # main-move diffs kept; older ones are dropped

    @staticmethod
    def copy(result):
        """A copy the caller may change without changing what is remembered (the file list included)."""
        return {**result, "conflictFiles": list(result.get("conflictFiles") or [])}

    @staticmethod
    def names(text):
        return frozenset(line.strip() for line in str(text or "").splitlines() if line.strip())

    @staticmethod
    def touches(main_paths, branch_paths):
        """True when a path changed on main is one the branch changes, or lies above or below one (a file replaced by a folder, or the reverse)."""
        if main_paths & branch_paths:
            return True
        for a in main_paths:
            for b in branch_paths:
                if a.startswith(b + "/") or b.startswith(a + "/"):
                    return True
        return False

    @classmethod
    def main_changed(cls, repo, old, new, run_git):
        key = (repo, old, new)
        if key not in cls.main_moves:
            try:
                value = cls.names(run_git(["diff", "--name-only", "--no-renames", old, new], repo))
            except Exception:  # noqa: BLE001 -- unreadable means "unknown": the caller runs the real check
                value = None
            if len(cls.main_moves) >= cls.MAX_MOVES:
                cls.main_moves.pop(next(iter(cls.main_moves)))
            cls.main_moves[key] = value
        return cls.main_moves[key]

    @classmethod
    def files_of(cls, repo, base, head, run_git):
        key = (repo, head)
        if key not in cls.branch_files:
            try:
                cls.branch_files[key] = cls.names(run_git(["diff", "--name-only", "--no-renames", f"{base}...{head}"], repo))
            except Exception:  # noqa: BLE001
                cls.branch_files[key] = None
        return cls.branch_files[key]

    @classmethod
    def reset(cls):
        with cls.lock:
            cls.last.clear(); cls.squashed.clear(); cls.main_moves.clear(); cls.branch_files.clear()
            cls.counts.update(checked=0, carried=0, shared=0); cls.in_flight.clear()


class Store:
    """The carried answers on disk, so a dashboard reload does not start again from nothing.

    2026-11-30: the answers lived only in memory. Every merge that changed a dashboard file reloaded the dashboard, the next branch list then ran the real check for
    every unmerged branch again (over a thousand checkouts, about half an hour under load), and verdict posts timed out behind it. Off until enable(path) is called,
    which only the real server does at start (app.py): tests and one-off imports never read or write a state file. A file that is missing, unreadable or of another
    shape is ignored. Writes are atomic (a temp file, then rename) and at most one every SAVE_EVERY_S seconds while checks are completing; flush() writes at once.
    """
    path = None
    saved_at = 0.0
    dirty = False
    SAVE_EVERY_S = 5.0
    clock = time.monotonic

    @classmethod
    def enable(cls, path):
        """Start persisting to `path` and load what it holds. Returns the number of answers loaded."""
        with Carry.lock:
            cls.path = str(path)
            cls.saved_at, cls.dirty = cls.clock(), False
            try:
                with open(cls.path, encoding="utf-8") as fh:
                    data = json.load(fh)
            except (OSError, ValueError):
                return 0
            loaded = 0
            for item in data.get("answers", []) if isinstance(data, dict) else []:
                try:
                    repo, branch, head, base, result = item["repo"], item["branch"], item["head"], item["base"], item["result"]
                except (KeyError, TypeError):
                    continue
                if not all(isinstance(x, str) and x for x in (repo, branch, head, base)) or not isinstance(result, dict) or result.get("checked") is not True:
                    continue
                Carry.last[(repo, branch)] = {"head": head, "base": base, "result": Carry.copy(result)}
                loaded += 1
            for item in data.get("squashed", []) if isinstance(data, dict) else []:
                if isinstance(item, dict) and all(isinstance(item.get(k), str) and item[k] for k in ("repo", "branch", "head", "base")) and isinstance(item.get("value"), bool):
                    Carry.squashed[(item["repo"], item["branch"])] = {**{k: item[k] for k in ("head", "base", "value")}, "files": [f for f in item.get("files") or [] if isinstance(f, str)]}
            return loaded

    @classmethod
    def disable(cls):
        with Carry.lock:
            cls.path, cls.dirty = None, False

    @classmethod
    def changed(cls):
        """Called (under Carry.lock) after an answer was stored: write now if the last write is old enough, else leave it for the next call or flush()."""
        if not cls.path:
            return
        cls.dirty = True
        if cls.clock() - cls.saved_at >= cls.SAVE_EVERY_S:
            cls.write()

    @classmethod
    def flush(cls):
        with Carry.lock:
            if cls.path and cls.dirty:
                cls.write()

    @classmethod
    def write(cls):
        answers = [{"repo": k[0], "branch": k[1], "head": v["head"], "base": v["base"], "result": v["result"]} for k, v in Carry.last.items()]
        tmp = f"{cls.path}.{os.getpid()}.tmp"
        try:
            os.makedirs(os.path.dirname(cls.path) or ".", exist_ok=True)
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump({"version": 1, "answers": answers, "squashed": [{"repo": k[0], "branch": k[1], **v} for k, v in Carry.squashed.items()]}, fh)
            os.replace(tmp, cls.path)
            cls.saved_at, cls.dirty = cls.clock(), False
        except OSError:
            try:
                os.unlink(tmp)
            except OSError:
                pass   # nothing to clean up; the answers stay in memory and the next change tries again


def squashed_answer(repo_root, branch, base_sha, head_sha, compute, run_git):
    """Is the branch's content on main already? The carried answer while main's move touches none of the branch's files, else `compute()` -> True, False or None (unknown, never kept)."""
    repo = str(repo_root)
    key = (repo, branch)
    if not base_sha or not head_sha:
        return compute()
    with Carry.lock:
        prev = Carry.squashed.get(key)
        if prev and prev["head"] == head_sha:
            if prev["base"] == base_sha:
                return prev["value"]
            moved = Carry.main_changed(repo, prev["base"], base_sha, run_git)
            mine = frozenset(prev["files"]) if prev.get("files") else Carry.files_of(repo, prev["base"], head_sha, run_git)
            if mine and not prev.get("files"):
                prev["files"] = sorted(mine)   # the same for as long as the head is the same: read once, kept on disk
                Store.changed()
            if moved is not None and mine is not None and not Carry.touches(moved, mine):
                prev["base"] = base_sha
                return prev["value"]
    value = compute()
    if isinstance(value, bool):
        with Carry.lock:
            Carry.squashed[key] = {"head": head_sha, "base": base_sha, "value": value}
            Store.changed()
    return value


def conflict_answer(repo_root, branch, base_sha, head_sha, check, run_git):
    """The conflict answer for `branch` at (base_sha, head_sha): the carried one when main's move cannot have changed it, else `check()` (the real merge in a checkout).

    check() -> {"willConflict": bool | None, "conflictFiles": [...], "checked": bool}. A result that is not `checked` is never remembered and never carried.
    run_git(args, cwd) -> stdout, raising on failure (app._run_git).
    """
    repo = str(repo_root)
    key = (repo, branch)
    with Carry.lock:
        prev = Carry.last.get(key)
        carried = None
        if base_sha and head_sha and prev and prev["head"] == head_sha:
            if prev["base"] == base_sha:
                carried = prev["result"]
            else:
                moved = Carry.main_changed(repo, prev["base"], base_sha, run_git)
                mine = Carry.files_of(repo, prev["base"], head_sha, run_git)
                if moved is not None and mine is not None and ATTRIBUTES not in moved and not Carry.touches(moved, mine):
                    prev["base"] = base_sha
                    carried = prev["result"]
        if carried is not None:
            Carry.counts["carried"] += 1
            return Carry.copy(carried)
    # One real check per (branch, tip, main) at a time. The branch list is built by several requests at once after the cache is dropped (a verdict, a merge, a reload),
    # and each of them used to run the same checkout-and-merge for the same branch: N requests meant N times the work (2026-11-30: 190 request threads, a status call
    # taking 7 seconds). A caller that finds the check already running waits for it and takes its answer.
    flight_key = (repo, branch, head_sha, base_sha)
    with Carry.lock:
        waiting_for = Carry.in_flight.get(flight_key) if base_sha and head_sha else None
        if waiting_for is None and base_sha and head_sha:
            mine = Carry.in_flight[flight_key] = {"done": threading.Event(), "result": None}
        else:
            mine = None
    if waiting_for is not None:
        if waiting_for["done"].wait(Carry.FLIGHT_WAIT_S) and isinstance(waiting_for["result"], dict):
            with Carry.lock:
                Carry.counts["shared"] += 1
            return Carry.copy(waiting_for["result"])
        return check()   # the other caller failed or took too long: do the work ourselves, without storing over it
    result = None
    try:
        result = check()
    finally:
        with Carry.lock:
            Carry.counts["checked"] += 1
            if isinstance(result, dict) and result.get("checked") is True and base_sha and head_sha:
                Carry.last[key] = {"head": head_sha, "base": base_sha, "result": Carry.copy(result)}
                Carry.branch_files.pop((repo, head_sha), None)   # read again against this base the next time main moves
                Store.changed()
            # A check that failed stores nothing. An older answer, if there is one, keeps its OLDER base, so the next ask compares main's whole move since then and checks again.
            if mine is not None:
                mine["result"] = result if isinstance(result, dict) else None
                Carry.in_flight.pop(flight_key, None)
                mine["done"].set()
    return result


# The carried answers sit beside branch_git_memo's cache and are emptied with it.
branch_git_memo.on_reset(Carry.reset)
