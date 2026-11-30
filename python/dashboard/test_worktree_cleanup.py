"""Tests for ``_cleanup_worktree`` and ``_worktree_add_timeout``.

Uses a real ``git init`` repo in a tempdir -- no network, no fixtures beyond
the standard library.  Mirrors the contract documented in
``app_branch_helpers.py`` so a regression in the helper is caught here.

Run: python3 -I -m unittest python.dashboard.test_worktree_cleanup -v   (from the repo root)
"""

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from app_branch_helpers import _cleanup_worktree, _worktree_add_timeout  # noqa: E402


def _make_real_repo(tmpdir):
    """Create a real git repo under *tmpdir* with one commit on ``main``.

    Uses a non-bare working clone so ``git worktree add`` has a ref to attach
    detached worktrees to -- no network, no push.
    """
    repo = os.path.join(tmpdir, "repo")
    subprocess.run(["git", "init", "-b", "main", repo], check=True, capture_output=True, text=True)
    subprocess.run(
        ["git", "-C", repo, "config", "user.email", "test@local"],
        check=True, capture_output=True, text=True,
    )
    subprocess.run(
        ["git", "-C", repo, "config", "user.name", "Test"],
        check=True, capture_output=True, text=True,
    )
    dummy = os.path.join(repo, "dummy.txt")
    with open(dummy, "w") as fh:
        fh.write("initial\n")
    subprocess.run(
        ["git", "-C", repo, "add", "dummy.txt"],
        check=True, capture_output=True, text=True,
    )
    subprocess.run(
        ["git", "-C", repo, "commit", "-m", "initial"],
        check=True, capture_output=True, text=True,
    )
    return repo


class WorktreeAddTimeoutTests(unittest.TestCase):
    """Tests for ``_worktree_add_timeout``."""

    def setUp(self):
        self._orig = os.environ.pop("AGENT_MANAGER_WORKTREE_ADD_TIMEOUT", None)

    def tearDown(self):
        if self._orig is not None:
            os.environ["AGENT_MANAGER_WORKTREE_ADD_TIMEOUT"] = self._orig
        else:
            os.environ.pop("AGENT_MANAGER_WORKTREE_ADD_TIMEOUT", None)

    def test_default_when_unset(self):
        """Without the env var set, the helper returns the documented default of 30."""
        self.assertEqual(_worktree_add_timeout(), 30)

    def test_valid_override(self):
        """A positive integer in the env var is returned as-is."""
        os.environ["AGENT_MANAGER_WORKTREE_ADD_TIMEOUT"] = "120"
        self.assertEqual(_worktree_add_timeout(), 120)

    def test_invalid_value_falls_back_to_30(self):
        """Non-numeric, negative, and zero values all fall back to 30."""
        for bad in ("not-a-number", "-5", "0", "abc"):
            os.environ["AGENT_MANAGER_WORKTREE_ADD_TIMEOUT"] = bad
            self.assertEqual(
                _worktree_add_timeout(), 30,
                msg=f"expected fallback to 30 for value {bad!r}",
            )


class CleanupWorktreeTests(unittest.TestCase):
    """Tests for ``_cleanup_worktree`` against a real git repo."""

    def setUp(self):
        self.tmpdir = tempfile.mkdtemp(prefix="test-cleanup-wt-")
        self.repo = _make_real_repo(self.tmpdir)

    def tearDown(self):
        import shutil
        shutil.rmtree(self.tmpdir, ignore_errors=True)

    def _add_detached_worktree(self, prefix="wt-"):
        """Create a real detached worktree and return its path."""
        path = os.path.join(self.tmpdir, prefix)
        subprocess.run(
            ["git", "-C", self.repo, "worktree", "add", "--detach", "--quiet", path, "HEAD"],
            check=True, capture_output=True, text=True,
        )
        return path

    def test_normal_worktree_is_removed(self):
        """A healthy detached worktree is gone after cleanup."""
        wt = self._add_detached_worktree("normal-")
        self.assertTrue(os.path.isdir(wt))
        _cleanup_worktree(self.repo, wt)
        self.assertFalse(os.path.exists(wt))

    def test_locked_initializing_entry_with_missing_dir_is_fully_removed(self):
        """A worktree whose dir is gone but whose worktrees/<id>/locked file
        still exists is fully pruned: the entry dir and its files disappear."""
        wt = self._add_detached_worktree("lockable-")
        # Force a stale 'locked' marker without a real lock, simulating an
        # 'initializing' entry whose directory was removed out from under git.
        common_out = subprocess.run(
            ["git", "-C", self.repo, "rev-parse", "--git-common-dir"],
            capture_output=True, text=True, check=True,
        )
        common_dir = os.path.join(self.repo, common_out.stdout.strip())
        wt_root = os.path.join(common_dir, "worktrees")
        # Find the entry whose gitdir points at our worktree.
        target_entry = None
        for name in os.listdir(wt_root):
            gitdir_path = os.path.join(wt_root, name, "gitdir")
            try:
                with open(gitdir_path) as fh:
                    recorded = fh.read().strip()
            except OSError:
                continue
            if os.path.dirname(os.path.abspath(recorded)) == os.path.abspath(wt):
                target_entry = os.path.join(wt_root, name)
                break
        self.assertIsNotNone(target_entry, "could not locate worktree entry")
        # Remove the directory to simulate the 'dir gone' case.
        import shutil as _shutil
        _shutil.rmtree(wt, ignore_errors=True)
        self.assertFalse(os.path.exists(wt))
        # Ensure the entry is marked locked (the 'initializing' state we simulate).
        locked_path = os.path.join(target_entry, "locked")
        with open(locked_path, "w") as fh:
            fh.write("initializing\n")
        # There should be no 'locked' entry after cleanup because the dir is gone.
        _cleanup_worktree(self.repo, wt)
        self.assertFalse(os.path.exists(wt))
        # The worktree entry itself should also be pruned from the worktrees/ dir.
        self.assertFalse(
            os.path.isdir(target_entry),
            "stale worktree entry still present after cleanup",
        )

    def test_healthy_entry_including_locked_one_survives_cleanup_of_other(self):
        """Cleanup of one worktree must NOT touch another, even a locked one.

        This is the regression the task description calls out: a prior version
        of the test only asserted the cleaned-up path was removed but did not
        confirm a sibling entry survived.  Here we create a second real
        worktree, lock it, then clean up the first -- the second's directory
        AND its worktrees/<id>/ entry must both still exist afterward.
        """
        wt_a = self._add_detached_worktree("a-")
        wt_b = self._add_detached_worktree("b-locked-")
        self.assertTrue(os.path.isdir(wt_a))
        self.assertTrue(os.path.isdir(wt_b))

        # Lock worktree B in place so it has a 'locked' marker.
        common_out = subprocess.run(
            ["git", "-C", self.repo, "rev-parse", "--git-common-dir"],
            capture_output=True, text=True, check=True,
        )
        common_dir = os.path.join(self.repo, common_out.stdout.strip())
        wt_root = os.path.join(common_dir, "worktrees")
        entry_b = None
        for name in os.listdir(wt_root):
            gitdir_path = os.path.join(wt_root, name, "gitdir")
            try:
                with open(gitdir_path) as fh:
                    recorded = fh.read().strip()
            except OSError:
                continue
            if os.path.dirname(os.path.abspath(recorded)) == os.path.abspath(wt_b):
                entry_b = os.path.join(wt_root, name)
                break
        self.assertIsNotNone(entry_b, "could not locate worktree B's entry")
        locked_path_b = os.path.join(entry_b, "locked")
        if not os.path.exists(locked_path_b):
            with open(locked_path_b, "w") as fh:
                fh.write("locked by test\n")

        # Record pre-cleanup state of B so we can assert it is unchanged.
        entry_b_mtime_before = os.path.getmtime(entry_b)
        entry_b_exists_before = os.path.isdir(entry_b)
        wt_b_exists_before = os.path.isdir(wt_b)

        # Now clean up ONLY worktree A.
        _cleanup_worktree(self.repo, wt_a)

        # A should be gone.
        self.assertFalse(os.path.exists(wt_a))

        # B -- directory AND entry -- must still exist, unchanged.
        self.assertTrue(
            os.path.isdir(wt_b),
            "worktree B directory was removed by cleanup of A",
        )
        self.assertTrue(
            os.path.isdir(entry_b),
            "worktree B entry was removed by cleanup of A",
        )
        self.assertEqual(
            os.path.getmtime(entry_b), entry_b_mtime_before,
            "worktree B entry was modified by cleanup of A",
        )
        self.assertTrue(
            os.path.exists(locked_path_b),
            "worktree B locked marker was removed by cleanup of A",
        )
        self.assertTrue(
            wt_b_exists_before and os.path.isdir(wt_b),
            "worktree B directory disappeared after cleanup of A",
        )


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
