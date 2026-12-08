"""FF-2/2c: Unmerged Branches project filter and repo chip (read side).

unittest-style, because python/tests uses unittest and pytest is not declared. The
previous pytest-style bare functions were never collected by the repo's runner.

Run: python3 -m unittest discover -s python/tests -p 'test_unmerged_branches_project.py' -v
"""
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
DASHBOARD = os.path.normpath(os.path.join(HERE, "..", "dashboard"))
if DASHBOARD not in sys.path:
    sys.path.insert(0, DASHBOARD)

import branch_projects  # noqa: E402


def _git(cwd, *args):
    subprocess.run(
        ["git", "-c", "user.email=test@example.invalid", "-c", "user.name=test", *args],
        cwd=cwd, check=True, capture_output=True,
    )


def _make_repo(path, branch):
    """A real git repo with one commit on `branch` (plus a work commit)."""
    os.makedirs(path)
    _git(path, "init", "-q")
    with open(os.path.join(path, "README.md"), "w") as f:
        f.write("init\n")
    _git(path, "add", ".")
    _git(path, "commit", "-q", "-m", "init")
    _git(path, "checkout", "-q", "-b", branch)
    with open(os.path.join(path, "work.txt"), "w") as f:
        f.write("work\n")
    _git(path, "add", ".")
    _git(path, "commit", "-q", "-m", "work")
    return path


def _branch_names(path):
    out = subprocess.run(
        ["git", "for-each-ref", "--format=%(refname:short)", "refs/heads"],
        cwd=path, check=True, capture_output=True, text=True,
    )
    return out.stdout.split()


class TestUnmergedBranchesProject(unittest.TestCase):
    def setUp(self):
        self.tmp = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.repo1 = _make_repo(os.path.join(self.tmp, "repo1"), "agent/test-branch")
        self.repo2 = _make_repo(os.path.join(self.tmp, "repo2"), "agent/test-branch")
        self.active_root = self.repo1

    def _projects(self):
        return [
            {"label": "repo1", "repoRoot": self.repo1, "pipelineDir": self.repo1, "active": True},
            {"label": "repo2", "repoRoot": self.repo2, "pipelineDir": self.repo2, "active": False},
        ]

    def test_fixtures_are_real_git_repos(self):
        self.assertIn("agent/test-branch", _branch_names(self.repo1))
        self.assertIn("agent/test-branch", _branch_names(self.repo2))

    def test_default_is_active(self):
        """Filtering to the active project tags its branches with the active project."""
        active_branches = [{"branch": "agent/test-branch", "repoRoot": self.repo1}]
        with mock.patch.object(branch_projects, "registered_projects", lambda active: self._projects()):
            rows, err = branch_projects.filter_by_project(active_branches, self.active_root, self.repo1)
        self.assertIsNone(err)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["project"]["repoRoot"], self.repo1)
        self.assertEqual(rows[0]["project"]["label"], "repo1")
        self.assertTrue(rows[0]["project"]["active"])

    def test_all_lists_both(self):
        """All mode lists both projects' agent/* branches, each with its own project tag and repo root."""
        active_branches = [{"branch": "agent/test-branch", "repoRoot": self.repo1}]
        other = [({"label": "repo2", "repoRoot": self.repo2, "active": False},
                  [{"branch": "agent/test-branch", "pushedAt": "2026-01-01"}])]
        with mock.patch.object(branch_projects, "registered_projects", lambda active: self._projects()), \
                mock.patch.object(branch_projects, "other_project_branches", lambda active: (other, [])):
            rows, pending = branch_projects.combined_branches(active_branches, self.active_root)
        self.assertEqual(pending, [])
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0]["project"]["label"], "repo1")
        self.assertEqual(rows[0]["project"]["repoRoot"], self.repo1)
        self.assertEqual(rows[1]["project"]["label"], "repo2")
        self.assertEqual(rows[1]["project"]["repoRoot"], self.repo2)
        self.assertEqual(rows[1]["branch"], "agent/test-branch")

    def test_broken_repo_notice(self):
        """A failing project shows a row-level error notice; the other project's branches still list."""
        active_branches = [{"branch": "agent/test-branch", "repoRoot": self.repo1}]
        scan = {
            "pending": [],
            "errors": [{"label": "repo2", "error": "Scan failed: repository not accessible"}],
        }
        with mock.patch.object(branch_projects, "registered_projects", lambda active: self._projects()), \
                mock.patch.object(branch_projects, "other_project_branches", lambda active: ([], ["repo2"])), \
                mock.patch.object(branch_projects, "scan_status", lambda: scan):
            rows, _pending = branch_projects.combined_branches(active_branches, self.active_root)
            status = branch_projects.scan_status()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["project"]["label"], "repo1")
        self.assertEqual(len(status["errors"]), 1)
        self.assertEqual(status["errors"][0]["label"], "repo2")
        self.assertIn("error", status["errors"][0])

    def test_unknown_project(self):
        """An unregistered project param returns no rows and an error string."""
        with mock.patch.object(branch_projects, "registered_projects", lambda active: self._projects()):
            rows, err = branch_projects.filter_by_project([], self.active_root, "no-such-project")
        self.assertEqual(rows, [])
        self.assertEqual(err, "unknown project")


if __name__ == "__main__":
    unittest.main()
