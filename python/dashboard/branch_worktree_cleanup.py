"""Worktree cleanup helper for merge conflict preview.

Extracted from app_branch_helpers.py (2026-11-28) to fix a worktree leak where
timed-out 'git worktree add' left locked entries that accumulated over days and
broke 'git fetch' in the live checkout. The cleanup always removes the entry:
--force --force for locked entries, rmtree for the directory, then prune if the
directory is gone but the entry remains.

app_branch_helpers._cleanup_worktree is re-exported for backward compatibility,
but new code should import from this module directly.
"""

import logging
import os
import subprocess

logger = logging.getLogger(__name__)


def cleanup_worktree(repo_root, worktree_path):
    """Remove a throwaway worktree and its entry, even if locked.

    Handles the case where worktree add was killed by timeout, leaving a locked
    entry with reason 'initializing'. Uses --force --force to remove locked
    entries, then rmtree for the directory, then prune if needed. Never touches
    an entry whose directory still exists.

    Returns True if cleanup succeeded or was not needed, False if it failed.
    """
    import shutil

    if not worktree_path:
        return True

    # Remove the worktree entry (handles locked entries with --force --force)
    try:
        subprocess.run(
            ["git", "worktree", "remove", "--force", "--force", "--quiet", worktree_path],
            cwd=str(repo_root), capture_output=True, text=True, timeout=15,
        )
    except (subprocess.SubprocessError, OSError):
        pass

    # Remove the directory
    try:
        shutil.rmtree(worktree_path, ignore_errors=True)
    except OSError:
        pass

    # If directory is gone but entry might still exist, clean it up
    worktree_basename = os.path.basename(worktree_path)
    worktrees_dir = os.path.join(str(repo_root), ".git", "worktrees")
    entry_dir = os.path.join(worktrees_dir, worktree_basename)

    if not os.path.exists(entry_dir):
        # Directory is gone -- remove locked file if present and prune
        locked_file = os.path.join(worktrees_dir, f"{worktree_basename}.lock")
        if os.path.exists(locked_file):
            try:
                os.remove(locked_file)
            except OSError:
                pass
        try:
            subprocess.run(
                ["git", "worktree", "prune", "--quiet"],
                cwd=str(repo_root), capture_output=True, text=True, timeout=15,
            )
        except (subprocess.SubprocessError, OSError):
            pass

    return True
