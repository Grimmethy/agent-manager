"""Tests for merge_gate_rows: a real temporary git repo, a local bare origin, and a fake hub provider.

Every non-raising case checks that each returned row equals the matching row of list_unmerged_branches(force=True).
"""

import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import app  # noqa: E402
import merge_gate_rows  # noqa: E402


def git(cwd, *args):
    return subprocess.run(["git", *args], cwd=str(cwd), check=True, capture_output=True, text=True).stdout


class FakeHubProvider:
    def __init__(self, hubs_by_branch):
        self.hubs_by_branch = hubs_by_branch

    def hub_for_branch(self, qdir, branch, ids):
        return self.hubs_by_branch.get(branch)


def make_hub(pieces):
    """A coordinating hub whose pieces map piece id -> branch name. Its source is not holdable, so nothing is held."""
    return {
        "id": "HUB0001",
        "title": "Test hub",
        "state": "coordinating",
        "source": "function-length",
        "readyToMerge": False,
        "branch": None,
        "progress": {"built": 0, "done": 0, "total": len(pieces)},
        "subTasks": [{"id": pid, "title": pid, "status": "open", "phase": "open", "dependsOn": []} for pid in pieces],
        "pieceBranches": dict(pieces),
        "abandonedPieces": [],
        "pieceVerdicts": {},
        "integrationGate": {"status": None, "checks": None},
        "blockedReason": None,
    }


class MergeGateRowsTest(unittest.TestCase):
    def setUp(self):
        self.base = Path(tempfile.mkdtemp(prefix="mgr-test-"))
        self.origin = self.base / "origin.git"
        self.work = self.base / "work"
        self.pipeline = self.base / "pipeline"
        (self.pipeline / "queue").mkdir(parents=True)
        git(self.base, "init", "--bare", "-b", "main", str(self.origin))
        git(self.base, "init", "-b", "main", str(self.work))
        git(self.work, "config", "user.email", "test@example.invalid")
        git(self.work, "config", "user.name", "test")
        (self.work / "shared.txt").write_text("base\n")
        git(self.work, "add", ".")
        git(self.work, "commit", "-m", "base")
        git(self.work, "remote", "add", "origin", str(self.origin))
        git(self.work, "push", "origin", "main")
        self.hubs = {}
        self.provider = FakeHubProvider(self.hubs)
        patches = [
            mock.patch.object(app, "get_active_repo_root", lambda: str(self.work)),
            mock.patch.object(app, "get_pipeline_dir", lambda: self.pipeline),
            mock.patch.object(app, "get_hub_data_provider", lambda: self.provider),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(shutil.rmtree, self.base, True)

    def push_branch(self, name, filename, text):
        git(self.work, "checkout", "-q", "-b", name, "main")
        (self.work / filename).write_text(text)
        git(self.work, "add", ".")
        git(self.work, "commit", "-m", f"work on {name}")
        git(self.work, "push", "origin", name)
        git(self.work, "checkout", "-q", "main")

    def full_rows_by_branch(self):
        return {r["branch"]: r for r in app.list_unmerged_branches(force=True)}

    def assert_rows_match_full_list(self, rows):
        full = self.full_rows_by_branch()
        for row in rows:
            self.assertIn(row["branch"], full)
            self.assertEqual(row, full[row["branch"]])

    def test_plain_branch_builds_one_row(self):
        self.push_branch("agent/A", "a.txt", "a\n")
        rows, fetched_at = merge_gate_rows.merge_gate_rows("agent/A")
        self.assertEqual([r["branch"] for r in rows], ["agent/A"])
        self.assertIsNotNone(fetched_at)
        self.assertEqual(fetched_at, app._branch_fetch_state["at"])
        self.assert_rows_match_full_list(rows)

    def test_branch_with_two_siblings_builds_three_rows(self):
        self.push_branch("agent/A", "a.txt", "a\n")
        self.push_branch("agent/B", "b.txt", "b\n")
        self.push_branch("agent/C", "c.txt", "c\n")
        hub = make_hub({"P1": "agent/A", "P2": "agent/B", "P3": "agent/C"})
        self.hubs.update({"agent/A": hub, "agent/B": hub, "agent/C": hub})
        rows, _ = merge_gate_rows.merge_gate_rows("agent/A")
        self.assertEqual(sorted(r["branch"] for r in rows), ["agent/A", "agent/B", "agent/C"])
        self.assert_rows_match_full_list(rows)

    def test_conflicting_sibling_is_named_in_hub_sibling_conflicts(self):
        self.push_branch("agent/A", "shared.txt", "from A\n")
        self.push_branch("agent/B", "shared.txt", "from B\n")
        hub = make_hub({"P1": "agent/A", "P2": "agent/B"})
        self.hubs.update({"agent/A": hub, "agent/B": hub})
        rows, _ = merge_gate_rows.merge_gate_rows("agent/A")
        wanted = next(r for r in rows if r["branch"] == "agent/A")
        self.assertIn("agent/B", wanted["hubSiblingConflicts"])
        self.assert_rows_match_full_list(rows)

    def test_unclear_hub_falls_back_to_full_list(self):
        self.push_branch("agent/A", "a.txt", "a\n")
        self.push_branch("agent/B", "b.txt", "b\n")
        # agent/Z is named by a piece but never pushed, so the piece cannot be matched with certainty.
        hub = make_hub({"P1": "agent/A", "P2": "agent/Z"})
        self.hubs.update({"agent/A": hub})
        rows, fetched_at = merge_gate_rows.merge_gate_rows("agent/A")
        full = app.list_unmerged_branches(force=True)
        self.assertEqual(rows, full)
        self.assertEqual(sorted(r["branch"] for r in rows), ["agent/A", "agent/B"])
        self.assertIsNotNone(fetched_at)

    def test_wanted_branch_not_in_own_hub_falls_back_to_full_list(self):
        self.push_branch("agent/A", "a.txt", "a\n")
        self.push_branch("agent/B", "b.txt", "b\n")
        self.push_branch("agent/C", "c.txt", "c\n")
        self.push_branch("agent/D", "d.txt", "d\n")  # unmerged, not in the hub: the full list has four rows
        # agent/A is handed this hub, but the hub's pieces name only agent/B and agent/C.
        hub = make_hub({"P1": "agent/B", "P2": "agent/C"})
        self.hubs.update({"agent/A": hub})
        rows, fetched_at = merge_gate_rows.merge_gate_rows("agent/A")
        full = app.list_unmerged_branches(force=True)
        self.assertEqual(rows, full)
        self.assertEqual(sorted(r["branch"] for r in rows), ["agent/A", "agent/B", "agent/C", "agent/D"])
        self.assertIsNotNone(fetched_at)

    def test_failed_fetch_raises(self):
        self.push_branch("agent/A", "a.txt", "a\n")
        git(self.work, "remote", "set-url", "origin", str(self.base / "no-such-origin.git"))
        with self.assertRaises(RuntimeError):
            merge_gate_rows.merge_gate_rows("agent/A")

    def test_missing_or_merged_branch_gives_no_row(self):
        # agent/M has no commit beyond main, so it is already merged.
        git(self.work, "push", "origin", "main:refs/heads/agent/M")
        rows_missing, fetched_missing = merge_gate_rows.merge_gate_rows("agent/Nope")
        rows_merged, fetched_merged = merge_gate_rows.merge_gate_rows("agent/M")
        self.assertEqual(rows_missing, [])
        self.assertEqual(rows_merged, [])
        self.assertIsNotNone(fetched_missing)
        self.assertIsNotNone(fetched_merged)


if __name__ == "__main__":
    unittest.main()
