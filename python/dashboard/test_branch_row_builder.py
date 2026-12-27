"""Step 1 of the unmerged-list row extraction: _build_branch_row must give the same rows
as _build_unmerged_branch_list, one branch at a time. Uses a real temporary git repo;
the fetch is stubbed so no network or live refs are touched. The post-loop verdict
enrichment and hub sibling annotation are stubbed in both paths so only the per-branch
loop body is compared."""
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

_HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(_HERE))
sys.path.insert(0, str(_HERE.parent))

import app  # noqa: E402
import branch_git_memo  # noqa: E402
import branch_verdicts  # noqa: E402

_REAL_RUN_GIT = app._run_git
_GIT_ENV = {
    **os.environ,
    "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.invalid",
    "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.invalid",
}


def _fake_run_git(args, repo_root, *a, **kw):
    # Stub the fetch only; every other git call is the real one.
    if args and args[0] == "fetch":
        return ""
    return _REAL_RUN_GIT(args, repo_root, *a, **kw)


def _git(repo, *args):
    return subprocess.run(["git", "-C", repo, *args], check=True, capture_output=True,
                          text=True, env=_GIT_ENV).stdout.strip()


def _commit(repo, files, msg):
    for name, text in files.items():
        Path(repo, name).write_text(text, encoding="utf-8")
        _git(repo, "add", name)
    _git(repo, "commit", "-q", "-m", msg)
    return _git(repo, "rev-parse", "HEAD")


def _no_post_loop_enrichment():
    stack = [
        mock.patch.object(branch_verdicts, "enrich_branches_with_verdicts", lambda *a, **k: None),
        mock.patch.object(app, "_annotate_hub_sibling_conflicts", lambda *a, **k: None),
        mock.patch.object(app, "_run_git", side_effect=_fake_run_git),
    ]
    for p in stack:
        p.start()
    return stack


def _stop(stack):
    for p in stack:
        p.stop()


class BranchRowBuilderTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="branch-row-")
        cls.repo = os.path.join(cls.tmp, "repo")
        os.makedirs(cls.repo)
        _git(cls.repo, "init", "-q", "-b", "main")
        # Local identity so the merge preview (run without our env) can create merge commits.
        _git(cls.repo, "config", "user.name", "t")
        _git(cls.repo, "config", "user.email", "t@example.invalid")
        base = _commit(cls.repo, {"a.txt": "one\n"}, "base")
        _git(cls.repo, "checkout", "-q", "-b", "plain", base)
        plain = _commit(cls.repo, {"b.txt": "plain\n"}, "plain change")
        _git(cls.repo, "checkout", "-q", "-b", "conflict", base)
        conflict = _commit(cls.repo, {"a.txt": "two\n"}, "conflicting change")
        _git(cls.repo, "checkout", "-q", "-b", "merged", base)
        merged = _commit(cls.repo, {"c.txt": "merged\n"}, "merged change")
        _git(cls.repo, "checkout", "-q", "main")
        _git(cls.repo, "reset", "-q", "--hard", merged)
        main_head = _commit(cls.repo, {"a.txt": "three\n"}, "main moves")
        _git(cls.repo, "update-ref", "refs/remotes/origin/main", main_head)
        for name, sha in (("plain", plain), ("conflict", conflict), ("merged", merged)):
            _git(cls.repo, "update-ref", f"refs/remotes/origin/agent/{name}", sha)
            _git(cls.repo, "update-ref", f"refs/heads/agent/{name}", sha)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def _list(self):
        stack = _no_post_loop_enrichment()
        try:
            return app._build_unmerged_branch_list(
                force_fetch=True, repo_root=self.repo, pipeline_dir=self.repo, fetch_timeout=5)
        finally:
            _stop(stack)

    def _rows_one_at_a_time(self):
        main = app._detect_main_branch(self.repo)
        base_sha = _git(self.repo, "rev-parse", "--verify", "--quiet", f"origin/{main}")
        qdir = Path(self.repo) / "queue"
        raw = _git(self.repo, "for-each-ref",
                   "--format=%(refname:short)%09%(objectname)%09%(committerdate:iso-strict)%09%(subject)",
                   "refs/remotes/origin/agent/")
        rows = {}
        stack = _no_post_loop_enrichment()
        try:
            for line in raw.splitlines():
                full_ref, head_sha, pushed_at, subject = line.split("\t")
                rows[full_ref] = app._build_branch_row(
                    self.repo, Path(self.repo), qdir, main, base_sha, branch_git_memo.get,
                    full_ref, head_sha, pushed_at, subject)
        finally:
            _stop(stack)
        return rows

    def test_list_rows_equal_single_branch_rows(self):
        listed = self._list()
        per_ref = [r for r in self._rows_one_at_a_time().values() if r is not None]
        per_ref.sort(key=lambda r: r["pushedAt"])
        self.assertEqual([r["branch"] for r in per_ref], [b["branch"] for b in listed])
        for row in per_ref:
            match = next(b for b in listed if b["branch"] == row["branch"])
            for key, value in row.items():
                self.assertEqual(match[key], value, f"{row['branch']}:{key}")

    def test_merged_branch_is_none_and_absent_from_list(self):
        rows = self._rows_one_at_a_time()
        self.assertIsNone(rows["origin/agent/merged"])
        self.assertNotIn("agent/merged", [b["branch"] for b in self._list()])

    def test_conflict_flag_on_conflicting_branch_only(self):
        listed = {b["branch"]: b for b in self._list()}
        self.assertTrue(listed["agent/conflict"]["willConflict"])
        self.assertFalse(listed["agent/plain"]["willConflict"])


if __name__ == "__main__":
    unittest.main()
