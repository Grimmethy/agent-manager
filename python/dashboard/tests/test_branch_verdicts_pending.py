"""Tests for pending verdicts (held hub branches).

Tests that:
- POST to a held branch (exists on origin, not in listing) returns 200 with pending:true
- Pending file is created with correct structure
- After listing refresh with matching SHA, verdict is applied and pending file removed
- After listing refresh with different SHA, pending verdict is dropped
- A branch unknown to origin still returns 404
- No /fake/repo-* directories are created in the working tree
- PermissionError is handled gracefully for non-root users

Run: /media/model-cache/github/agent-manager/.venv/bin/python -m unittest python.dashboard.tests.test_branch_verdicts_pending
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

# Add the dashboard dir to path so we can import the modules under test
sys.path.insert(0, str(Path(__file__).parent.parent))

import branch_verdicts as bv  # noqa: E402
import branch_verdicts_pending as bvp  # noqa: E402


def git(args, cwd):
    """Run git and return stdout."""
    return subprocess.run(
        ["git", "-c", "user.name=t", "-c", "user.email=t@t", *args],
        cwd=str(cwd),
        check=True,
        capture_output=True,
        text=True,
    ).stdout


def run_git(args, cwd):
    """Same contract as app.py's _run_git: raises RuntimeError on nonzero exit."""
    proc = subprocess.run(["git", *args], cwd=str(cwd), capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed: {(proc.stderr or proc.stdout).strip()}")
    return proc.stdout


class PendingVerdictFixture:
    """Fixture for testing pending verdicts with a real git repo."""

    def __init__(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.origin, self.work, self.queue = (
            root / "origin.git",
            root / "work",
            root / "queue",
        )
        self.queue.mkdir()
        git(["init", "--bare", "-b", "master", str(self.origin)], root)
        git(["clone", str(self.origin), str(self.work)], root)
        git(["checkout", "-b", "master"], self.work)
        self.write("shared.txt", "line1\nline2\nline3\n")
        self.commit("base")
        git(["push", "origin", "master"], self.work)

    def write(self, name, text):
        (self.work / name).write_text(text)

    def commit(self, msg):
        git(["add", "-A"], self.work)
        git(["commit", "-m", msg], self.work)

    def branch_from_master(self, name):
        git(["checkout", "-B", name, "master"], self.work)

    def push(self, name):
        git(["push", "-f", "origin", name], self.work)
        git(["checkout", "master"], self.work)

    def sha(self, name):
        return git(["rev-parse", f"origin/{name}"], self.work).strip()

    def cleanup(self):
        self.tmp.cleanup()


class TestPendingVerdicts(unittest.TestCase):
    """Test pending verdict functionality."""

    def setUp(self):
        self.fx = PendingVerdictFixture()
        self.addCleanup(self.fx.cleanup)

    def test_store_and_get_pending_verdict(self):
        """Test storing and retrieving a pending verdict."""
        bvp.store_pending_verdict(
            str(self.fx.queue),
            "agent/feature-x",
            "abc123",
            "merge",
            ["looks good"],
            "manual",
        )
        pending = bvp.get_pending_verdict(str(self.fx.queue), "agent/feature-x")
        self.assertIsNotNone(pending)
        self.assertEqual(pending["branch"], "agent/feature-x")
        self.assertEqual(pending["headSha"], "abc123")
        self.assertEqual(pending["verdict"], "merge")
        self.assertEqual(pending["reasons"], ["looks good"])
        self.assertEqual(pending["source"], "manual")

    def test_get_pending_verdict_missing(self):
        """Test getting a pending verdict that doesn't exist."""
        pending = bvp.get_pending_verdict(str(self.fx.queue), "agent/nonexistent")
        self.assertIsNone(pending)

    def test_remove_pending_verdict(self):
        """Test removing a pending verdict."""
        bvp.store_pending_verdict(
            str(self.fx.queue),
            "agent/feature-x",
            "abc123",
            "merge",
            [],
            "manual",
        )
        self.assertTrue(bvp.remove_pending_verdict(str(self.fx.queue), "agent/feature-x"))
        pending = bvp.get_pending_verdict(str(self.fx.queue), "agent/feature-x")
        self.assertIsNone(pending)

    def test_remove_pending_verdict_missing(self):
        """Test removing a pending verdict that doesn't exist."""
        self.assertFalse(bvp.remove_pending_verdict(str(self.fx.queue), "agent/nonexistent"))

    def test_list_pending_verdicts(self):
        """Test listing all pending verdicts."""
        bvp.store_pending_verdict(
            str(self.fx.queue),
            "agent/feature-1",
            "sha1",
            "merge",
            [],
            "manual",
        )
        bvp.store_pending_verdict(
            str(self.fx.queue),
            "agent/feature-2",
            "sha2",
            "discard",
            [],
            "manual",
        )
        pending_list = bvp.list_pending_verdicts(str(self.fx.queue))
        self.assertEqual(len(pending_list), 2)
        branches = {p["branch"] for p in pending_list}
        self.assertEqual(branches, {"agent/feature-1", "agent/feature-2"})

    def test_list_pending_verdicts_empty(self):
        """Test listing pending verdicts when none exist."""
        pending_list = bvp.list_pending_verdicts(str(self.fx.queue))
        self.assertEqual(pending_list, [])

    def test_apply_pending_verdict_matching_sha(self):
        """Test applying a pending verdict when SHA matches."""
        # Create a branch and push it
        self.fx.branch_from_master("agent/feature-x")
        self.fx.write("feature.txt", "new feature\n")
        self.fx.commit("add feature")
        self.fx.push("agent/feature-x")
        sha = self.fx.sha("agent/feature-x")

        # Store a pending verdict
        bvp.store_pending_verdict(
            str(self.fx.queue),
            "agent/feature-x",
            sha,
            "merge",
            ["looks good"],
            "manual",
        )

        # Create a mock list_unmerged_branches that includes the branch
        def mock_list_unmerged_branches(force=False):
            return [{"branch": "agent/feature-x", "headSha": sha}]

        # Apply pending verdicts
        bvp.apply_pending_verdicts(
            str(self.fx.queue),
            self.fx.work,
            mock_list_unmerged_branches,
            run_git,
            bv,
        )

        # Verify the pending file is removed
        pending = bvp.get_pending_verdict(str(self.fx.queue), "agent/feature-x")
        self.assertIsNone(pending)

        # Verify the verdict was recorded
        verdicts = bv.load_verdicts(str(self.fx.queue))
        self.assertIn("agent/feature-x", verdicts)
        self.assertIn(sha, verdicts["agent/feature-x"])
        self.assertEqual(verdicts["agent/feature-x"][sha]["verdict"], "merge")

    def test_apply_pending_verdict_different_sha(self):
        """Test keeping (not applying) a pending verdict when the listed SHA differs."""
        # Create a branch and push it
        self.fx.branch_from_master("agent/feature-x")
        self.fx.write("feature.txt", "new feature\n")
        self.fx.commit("add feature")
        self.fx.push("agent/feature-x")
        sha1 = self.fx.sha("agent/feature-x")

        # Store a pending verdict with the current SHA
        bvp.store_pending_verdict(
            str(self.fx.queue),
            "agent/feature-x",
            sha1,
            "merge",
            [],
            "manual",
        )

        # Simulate the branch moving (different SHA)
        self.fx.branch_from_master("agent/feature-x")
        self.fx.write("feature2.txt", "another change\n")
        self.fx.commit("another change")
        self.fx.push("agent/feature-x")
        sha2 = self.fx.sha("agent/feature-x")

        # Create a mock list_unmerged_branches with the new SHA
        def mock_list_unmerged_branches(force=False):
            return [{"branch": "agent/feature-x", "headSha": sha2}]

        # Apply pending verdicts
        bvp.apply_pending_verdicts(
            str(self.fx.queue),
            self.fx.work,
            mock_list_unmerged_branches,
            run_git,
            bv,
        )

        # The parked file is KEPT when the listed head differs, and nothing is applied (operator decision)
        pending = bvp.get_pending_verdict(str(self.fx.queue), "agent/feature-x")
        self.assertIsNotNone(pending)

        # Verify no verdict was recorded
        verdicts = bv.load_verdicts(str(self.fx.queue))
        self.assertNotIn("agent/feature-x", verdicts)

    def test_apply_pending_verdict_branch_not_listed(self):
        """Test keeping a pending verdict when branch is still not listed."""
        # Store a pending verdict for a branch that doesn't exist yet
        bvp.store_pending_verdict(
            str(self.fx.queue),
            "agent/feature-x",
            "abc123",
            "merge",
            [],
            "manual",
        )

        # Create a mock list_unmerged_branches that doesn't include the branch
        def mock_list_unmerged_branches(force=False):
            return []

        # Apply pending verdicts
        bvp.apply_pending_verdicts(
            str(self.fx.queue),
            self.fx.work,
            mock_list_unmerged_branches,
            run_git,
            bv,
        )

        # Verify the pending file is still there
        pending = bvp.get_pending_verdict(str(self.fx.queue), "agent/feature-x")
        self.assertIsNotNone(pending)
        self.assertEqual(pending["branch"], "agent/feature-x")


class TestPendingVerdictRoute(unittest.TestCase):
    """Route-level tests for POST /api/git/branches/<branch>/verdict with unlisted-but-pushed branches.

    These tests use the Flask test client with mocks to cover:
    - Valid body for unlisted-but-pushed branch → 200 pending
    - Bad body (missing verdict) → 400
    - Bad body (invalid verdict) → 400
    - Unknown branch (not on origin) → 404
    - SHA mismatch → 409
    """

    def setUp(self):
        import app
        self.app = app
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.q = Path(self.tmp.name)
        self.client = app.app.test_client()
        # Mock list_unmerged_branches to return empty (no branches listed)
        # Mock _run_git to succeed for origin/agent/feature-x (branch exists on origin)
        self.patches = [
            mock.patch.object(app, "get_active_repo_root", return_value="/repo"),
            mock.patch.object(app, "queue_dir", return_value=self.q),
            mock.patch.object(app, "list_unmerged_branches", return_value=[]),
            mock.patch.object(app, "_invalidate_branch_cache"),
        ]
        for p in self.patches:
            p.start()
            self.addCleanup(p.stop)

    def _mock_run_git_for_pending(self, sha="abc123def456"):
        """Mock _run_git to simulate a branch that exists on origin but not in listing."""
        def mock_run_git(args, repo_root):
            if args[0] == "rev-parse":
                # Check if this is a --verify call for origin/agent/feature-x
                if "--verify" in args and len(args) > 2 and "origin/agent/feature-x" in args[2]:
                    return ""  # --verify succeeds
                # Check if this is a rev-parse for origin/agent/feature-x
                if "origin/agent/feature-x" in args[1]:
                    return sha + "\n"
            raise RuntimeError(f"git {' '.join(args)} failed")
        return mock.patch.object(self.app, "_run_git", side_effect=mock_run_git)

    def test_valid_body_unlisted_but_pushed_branch_returns_200_pending(self):
        """Unlisted-but-pushed branch with valid body → 200 with pending:true and pending file written."""
        with self._mock_run_git_for_pending(sha="sha-pending"):
            r = self.client.post(
                "/api/git/branches/agent/feature-x/verdict",
                json={"verdict": "merge", "reasons": ["looks good"], "source": "manual"},
            )
        self.assertEqual(r.status_code, 200)
        body = r.get_json()
        self.assertTrue(body["succeeded"])
        self.assertTrue(body["pending"])
        self.assertEqual(body["headSha"], "sha-pending")
        # Verify pending file was written
        pending = bvp.get_pending_verdict(str(self.q), "agent/feature-x")
        self.assertIsNotNone(pending)
        self.assertEqual(pending["verdict"], "merge")
        self.assertEqual(pending["headSha"], "sha-pending")

    def test_bad_body_missing_verdict_returns_400(self):
        """Unlisted-but-pushed branch with missing verdict field → 400, no pending file."""
        with self._mock_run_git_for_pending():
            r = self.client.post(
                "/api/git/branches/agent/feature-x/verdict",
                json={"reasons": ["no verdict"]},
            )
        self.assertEqual(r.status_code, 400)
        self.assertIn("reason", r.get_json())
        # Verify no pending file was written
        pending = bvp.get_pending_verdict(str(self.q), "agent/feature-x")
        self.assertIsNone(pending)

    def test_bad_body_invalid_verdict_returns_400(self):
        """Unlisted-but-pushed branch with invalid verdict → 400, no pending file."""
        with self._mock_run_git_for_pending():
            r = self.client.post(
                "/api/git/branches/agent/feature-x/verdict",
                json={"verdict": "ship-it", "reasons": [], "source": "manual"},
            )
        self.assertEqual(r.status_code, 400)
        self.assertIn("reason", r.get_json())
        # Verify no pending file was written
        pending = bvp.get_pending_verdict(str(self.q), "agent/feature-x")
        self.assertIsNone(pending)

    def test_unknown_branch_returns_404(self):
        """Branch not on origin → 404."""
        def mock_run_git_raises(args, repo_root):
            raise RuntimeError("git rev-parse failed")
        with mock.patch.object(self.app, "_run_git", side_effect=mock_run_git_raises):
            r = self.client.post(
                "/api/git/branches/agent/nonexistent",
                json={"verdict": "merge", "reasons": [], "source": "manual"},
            )
        self.assertEqual(r.status_code, 404)

    def test_sha_mismatch_returns_409(self):
        """Unlisted-but-pushed branch with sha in body that differs from origin → 409."""
        with self._mock_run_git_for_pending(sha="sha-actual"):
            r = self.client.post(
                "/api/git/branches/agent/feature-x/verdict",
                json={"verdict": "merge", "reasons": [], "source": "manual", "sha": "sha-old"},
            )
        self.assertEqual(r.status_code, 409)
        self.assertIn("reason", r.get_json())
        self.assertEqual(r.get_json()["headSha"], "sha-actual")
        # Verify no pending file was written
        pending = bvp.get_pending_verdict(str(self.q), "agent/feature-x")
        self.assertIsNone(pending)


S1 = "1" * 40
S2 = "2" * 40


class TestDirectSaveForUnlistedBranch(unittest.TestCase):
    """An unlisted branch whose named sha is origin's head is saved at once; no sha still parks; a listed branch never drops a parked copy."""

    BRANCH = "agent/feature-x"
    URL = "/api/git/branches/agent/feature-x/verdict"

    def setUp(self):
        import app
        self.app = app
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.q = Path(tmp.name)
        self.client = app.app.test_client()
        self.listing = []
        hub = mock.Mock()
        hub.hub_for_branch = lambda *a, **k: None
        self.patches = [
            mock.patch.object(app, "get_active_repo_root", return_value="/repo"),
            mock.patch.object(app, "queue_dir", return_value=self.q),
            mock.patch.object(app, "list_unmerged_branches", side_effect=lambda force=False, stale_ok=False: self.listing),
            mock.patch.object(app, "_invalidate_branch_cache"),
            mock.patch.object(app, "get_hub_data_provider", return_value=hub),
            mock.patch("branch_verdicts.write_task_log"),
            mock.patch.object(app, "_run_git", return_value=S1 + "\n"),
        ]
        for p in self.patches:
            p.start()
            self.addCleanup(p.stop)

    def _post(self, body):
        return self.client.post(self.URL, json=body)

    def _parked(self):
        return bvp.get_pending_verdict(str(self.q), self.BRANCH)

    def test_unlisted_branch_with_the_head_sha_is_saved_and_its_parked_copy_dropped(self):
        self.assertTrue(self._post({"verdict": "merge", "reasons": ["ok"], "source": "chat"}).get_json()["pending"])
        self.assertIsNotNone(self._parked())
        resp = self._post({"verdict": "merge", "reasons": ["ok"], "source": "chat", "sha": S1})
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(resp.get_json()["recorded"])
        self.assertEqual(bv.load_verdicts(str(self.q))[self.BRANCH][S1]["verdict"], "merge")
        self.assertIsNone(self._parked())

    def _saved(self):
        return bv.load_verdicts(str(self.q))[self.BRANCH][S1]["verdict"]

    def _save_worker_merge(self):
        resp = self._post({"verdict": "merge", "reasons": ["ok"], "source": "worker", "sha": S1})
        self.assertTrue(resp.get_json()["recorded"])

    def test_a_persons_hold_without_a_sha_is_saved_over_a_saved_merge(self):
        self._save_worker_merge()
        resp = self._post({"verdict": "hold", "reasons": ["defect"], "source": "chat"})
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(resp.get_json()["recorded"])
        self.assertEqual(self._saved(), "hold")
        self.assertIsNone(self._parked())

    def test_a_persons_batch_hold_is_saved_over_a_saved_merge_with_and_without_a_sha(self):
        for extra in ({}, {"sha": S1}):
            with self.subTest(extra=extra):
                (self.q / "branch-verdicts.json").unlink(missing_ok=True)
                self._save_worker_merge()
                item = {"branch": self.BRANCH, "verdict": "hold", "reasons": ["defect"], "source": "chat", **extra}
                result = self.client.post("/api/git/branches/verdicts", json={"verdicts": [item]}).get_json()["results"][0]
                self.assertTrue(result["succeeded"], result)
                self.assertNotIn("pending", result)
                self.assertEqual(self._saved(), "hold")

    def _batch(self, *items):
        return self.client.post("/api/git/branches/verdicts", json={"verdicts": [{"branch": self.BRANCH, "reasons": ["r"], **i} for i in items]})

    def test_an_automatic_batch_verdict_does_not_replace_a_persons_parked_one(self):
        for verdict in ("hold", "discard"):
            with self.subTest(verdict=verdict):
                bvp.store_pending_verdict(str(self.q), self.BRANCH, S1, verdict, ["defect"], "chat")
                result = self._batch({"verdict": "merge", "source": "worker", "sha": S1}).get_json()["results"][0]
                self.assertFalse(result["succeeded"])
                self.assertIn("verdict", result["reason"])
                self.assertEqual((self._parked()["verdict"], self._parked()["source"]), (verdict, "chat"))

    def test_an_unreadable_parked_file_of_a_listed_branch_fails_that_item_only(self):
        self.listing = [{"branch": b, "headSha": S1, "mainBranch": "master"} for b in (self.BRANCH, "agent/next")]
        bvp.store_pending_verdict(str(self.q), self.BRANCH, S1, "discard", ["defect"], "chat")
        bvp._pending_path(str(self.q), self.BRANCH).write_text("{broken")
        resp = self._batch({"verdict": "merge", "source": "worker", "sha": S1}, {"branch": "agent/next", "verdict": "merge", "source": "worker", "sha": S1})
        self.assertEqual(resp.status_code, 200)
        failed, saved = resp.get_json()["results"]
        self.assertEqual((failed["succeeded"], failed["status"]), (False, 500))
        self.assertTrue(saved["succeeded"])

    def test_an_unreadable_parked_file_does_not_stop_a_persons_verdict_on_a_listed_branch(self):
        self.listing = [{"branch": self.BRANCH, "headSha": S1, "mainBranch": "master"}]
        bvp.store_pending_verdict(str(self.q), self.BRANCH, S1, "discard", ["defect"], "chat")
        bvp._pending_path(str(self.q), self.BRANCH).write_text("{broken")
        with mock.patch.object(bvp, "parked_for_supersede", side_effect=AssertionError("not read for a person")):
            resp = self._batch({"verdict": "hold", "source": "chat", "sha": S1})
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(resp.get_json()["results"][0]["succeeded"])
        self.assertEqual(self._saved(), "hold")

    def test_a_parked_discard_for_another_commit_or_from_a_worker_does_not_stop_a_listed_batch_merge(self):
        self.listing = [{"branch": self.BRANCH, "headSha": S1, "mainBranch": "master"}]
        for parked_sha, parked_by in ((S2, "chat"), (S1, "worker")):
            bvp.store_pending_verdict(str(self.q), self.BRANCH, parked_sha, "discard", ["defect"], parked_by)
            self.assertTrue(self._batch({"verdict": "merge", "source": "worker", "sha": S1}).get_json()["results"][0]["succeeded"], (parked_sha, parked_by))

    def test_a_listed_branch_batch_merge_does_not_replace_a_persons_parked_discard(self):
        self.listing = [{"branch": self.BRANCH, "headSha": S1, "mainBranch": "master"}]
        bvp.store_pending_verdict(str(self.q), self.BRANCH, S1, "discard", ["defect"], "chat")
        result = self._batch({"verdict": "merge", "source": "worker", "sha": S1}).get_json()["results"][0]
        self.assertFalse(result["succeeded"])
        self.assertEqual((self._parked()["verdict"], self._parked()["source"]), ("discard", "chat"))

    def test_an_automatic_verdict_over_a_saved_one_is_parked_not_saved(self):
        self._save_worker_merge()
        self.assertTrue(self._post({"verdict": "needs-work", "reasons": ["r"], "source": "worker"}).get_json()["pending"])
        self.assertTrue(self._batch({"verdict": "needs-work", "source": "worker"}).get_json()["results"][0]["pending"])
        self.assertEqual(self._saved(), "merge")

    def test_a_persons_batch_merge_over_a_saved_verdict_is_parked_not_saved(self):
        self._save_worker_merge()
        self.assertTrue(self._batch({"verdict": "merge", "source": "chat"}).get_json()["results"][0]["pending"])

    def test_a_batch_hold_drops_the_parked_copy_of_the_same_commit_only(self):
        for parked_sha, stays in ((S1, False), (S2, True)):
            with self.subTest(parked_sha=parked_sha):
                (self.q / "branch-verdicts.json").unlink(missing_ok=True)
                self._save_worker_merge()
                bvp.store_pending_verdict(str(self.q), self.BRANCH, parked_sha, "needs-work", ["old"], "chat")
                self.assertTrue(self._batch({"verdict": "hold", "source": "chat"}).get_json()["results"][0]["succeeded"])
                self.assertEqual(self._parked() is not None, stays)

    def test_a_batch_store_that_cannot_be_written_answers_for_that_item_only(self):
        self._save_worker_merge()
        import branch_verdicts as bv
        real, calls = bv.record_verdict, []

        def first_write_fails(*args, **kwargs):
            calls.append(1)
            if len(calls) == 1:
                raise OSError("disk full")
            return real(*args, **kwargs)

        with mock.patch("branch_verdicts.record_verdict", side_effect=first_write_fails):
            resp = self._batch({"verdict": "hold", "source": "chat"}, {"verdict": "hold", "source": "chat"})
        self.assertEqual(resp.status_code, 200)
        failed, saved = resp.get_json()["results"]
        self.assertFalse(failed["succeeded"])
        self.assertEqual(failed["status"], 500)
        self.assertIn("disk full", failed["reason"])
        self.assertTrue(saved["succeeded"])
        self.assertEqual(self._saved(), "hold")

    def test_no_sha_parks_as_before(self):
        resp = self._post({"verdict": "merge", "reasons": ["ok"], "source": "chat"})
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(resp.get_json()["pending"])
        self.assertIsNotNone(self._parked())
        self.assertNotIn(self.BRANCH, bv.load_verdicts(str(self.q)))

    def test_a_sha_that_is_not_origin_head_is_409(self):
        resp = self._post({"verdict": "merge", "reasons": ["ok"], "source": "chat", "sha": S2})
        self.assertEqual(resp.status_code, 409)
        self.assertEqual(resp.get_json()["headSha"], S1)
        self.assertIsNone(self._parked())

    def test_an_unreadable_store_is_500_and_is_not_changed(self):
        store = self.q / "branch-verdicts.json"
        store.write_text("{not json", encoding="utf-8")
        resp = self._post({"verdict": "merge", "reasons": ["ok"], "source": "chat", "sha": S1})
        self.assertEqual(resp.status_code, 500)
        self.assertIn("reason", resp.get_json())
        self.assertEqual(store.read_text(encoding="utf-8"), "{not json")

    def test_an_automatic_verdict_does_not_replace_a_persons_parked_verdict_on_a_listed_branch(self):
        self.listing = [{"branch": self.BRANCH, "headSha": S1, "mainBranch": "master"}]
        bvp.store_pending_verdict(str(self.q), self.BRANCH, S1, "hold", ["defect"], "chat")
        for source in ("worker", "deterministic"):
            resp = self._post({"verdict": "merge", "reasons": ["tests pass"], "source": source, "sha": S1})
            self.assertEqual(resp.status_code, 409)
            self.assertIn("a person's parked verdict stands", resp.get_json()["reason"])
        self.assertIsNone((bv.load_verdicts(str(self.q)).get(self.BRANCH) or {}).get(S1))
        self.assertEqual(self._parked()["verdict"], "hold")
        self.assertEqual(self._post({"verdict": "merge", "reasons": ["ok"], "source": "chat", "sha": S1}).status_code, 200)

    def test_a_parked_verdict_for_another_commit_or_from_a_worker_does_not_stop_a_listed_automatic_verdict(self):
        self.listing = [{"branch": self.BRANCH, "headSha": S1, "mainBranch": "master"}]
        for parked_sha, parked_by in ((S2, "chat"), (S1, "worker")):
            bvp.store_pending_verdict(str(self.q), self.BRANCH, parked_sha, "hold", ["defect"], parked_by)
            resp = self._post({"verdict": "merge", "reasons": ["ok"], "source": "worker", "sha": S1})
            self.assertEqual(resp.status_code, 200, (parked_sha, parked_by))

    def test_an_unreadable_parked_file_answers_500_to_a_worker_and_does_not_stop_a_person(self):
        self.listing = [{"branch": self.BRANCH, "headSha": S1, "mainBranch": "master"}]
        bvp.store_pending_verdict(str(self.q), self.BRANCH, S1, "hold", ["defect"], "chat")
        bvp._pending_path(str(self.q), self.BRANCH).write_text("{broken")
        self.assertEqual(self._post({"verdict": "merge", "reasons": ["ok"], "source": "worker", "sha": S1}).status_code, 500)
        self.assertIsNone((bv.load_verdicts(str(self.q)).get(self.BRANCH) or {}).get(S1))
        self.assertEqual(self._post({"verdict": "hold", "reasons": ["no"], "source": "chat", "sha": S1}).status_code, 200)

    def test_a_listed_branch_never_drops_a_persons_parked_verdict(self):
        self.listing = [{"branch": self.BRANCH, "headSha": S1, "mainBranch": "master"}]
        bvp.store_pending_verdict(str(self.q), self.BRANCH, S1, "hold", ["defect"], "chat")
        steps = [
            {"verdict": "merge", "reasons": ["tests pass"], "source": "worker", "sha": S1},
            {"verdict": "needs-work", "reasons": ["tests pass"], "source": "deterministic", "sha": S1},
            {"verdict": "merge", "reasons": ["ok"], "source": "chat"},
        ]
        for body in steps:
            with self.subTest(body=body):
                self._post(body)
                parked = self._parked()
                self.assertIsNotNone(parked)
                self.assertEqual((parked["verdict"], parked["source"], parked["headSha"]), ("hold", "chat", S1))


class TestUnlistedSaveAndParkedCopy(unittest.TestCase):
    """Route tests: an unlisted branch whose sha is origin's head is saved at once; a listed branch never drops a parked copy."""

    BRANCH = "agent/feature-x"
    SHA = "a" * 40

    def setUp(self):
        import app
        self.app = app
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.q = Path(self.tmp.name)
        self.listing = []
        self.head = self.SHA
        self.client = app.app.test_client()
        hub = mock.Mock()
        hub.hub_for_branch = lambda *a, **k: None
        patches = [
            mock.patch.object(app, "get_active_repo_root", return_value="/repo"),
            mock.patch.object(app, "queue_dir", return_value=self.q),
            mock.patch.object(app, "list_unmerged_branches", side_effect=lambda force=False, stale_ok=False: self.listing),
            mock.patch.object(app, "_invalidate_branch_cache"),
            mock.patch.object(app, "get_hub_data_provider", return_value=hub),
            mock.patch("branch_verdicts.write_task_log"),
            mock.patch.object(app, "_run_git", side_effect=self._git),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def _git(self, args, repo_root):
        if args and args[0] == "rev-parse":
            return self.head + "\n"
        return ""

    def _post(self, body):
        return self.client.post(f"/api/git/branches/{self.BRANCH}/verdict", json=body)

    def _parked(self):
        return bvp.get_pending_verdict(self.q, self.BRANCH)

    def test_unlisted_branch_with_the_head_sha_is_saved_and_its_parked_copy_dropped(self):
        bvp.store_pending_verdict(self.q, self.BRANCH, self.SHA, "merge", [], "worker")
        resp = self._post({"verdict": "merge", "reasons": ["ok"], "source": "chat", "sha": self.SHA})
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(resp.get_json()["recorded"])
        self.assertEqual(bv.load_verdicts(self.q)[self.BRANCH][self.SHA]["verdict"], "merge")
        self.assertIsNone(self._parked())

    def test_unlisted_branch_with_no_sha_is_parked_as_before(self):
        resp = self._post({"verdict": "merge", "reasons": ["ok"], "source": "chat"})
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(resp.get_json()["pending"])
        self.assertIsNotNone(self._parked())
        self.assertNotIn(self.BRANCH, bv.load_verdicts(self.q))

    def test_unlisted_branch_with_a_sha_that_is_not_the_head_is_409(self):
        resp = self._post({"verdict": "merge", "reasons": ["ok"], "source": "chat", "sha": "b" * 40})
        self.assertEqual(resp.status_code, 409)
        self.assertEqual(resp.get_json()["headSha"], self.SHA)
        self.assertIsNone(self._parked())

    def test_an_unreadable_store_answers_500_and_changes_nothing(self):
        store = self.q / "branch-verdicts.json"
        store.write_text("{not json", encoding="utf-8")
        resp = self._post({"verdict": "merge", "reasons": ["ok"], "source": "chat", "sha": self.SHA})
        self.assertEqual(resp.status_code, 500)
        self.assertIn("reason", resp.get_json())
        self.assertEqual(store.read_text(encoding="utf-8"), "{not json")

    def test_a_listed_branch_never_drops_a_persons_parked_hold(self):
        self.listing = [{"branch": self.BRANCH, "headSha": self.SHA, "mainBranch": "master"}]
        bvp.store_pending_verdict(self.q, self.BRANCH, self.SHA, "hold", ["defect"], "chat")
        # an automatic merge
        self.assertEqual(self._post({"verdict": "merge", "reasons": ["tests pass"], "source": "worker", "sha": self.SHA}).status_code, 409)
        self.assertIsNotNone(self._parked())
        # an automatic needs-work
        self.assertEqual(self._post({"verdict": "needs-work", "reasons": ["x"], "source": "worker", "sha": self.SHA}).status_code, 409)
        self.assertIsNotNone(self._parked())
        # a person's merge that does not name the parked hold
        self.assertEqual(self._post({"verdict": "merge", "reasons": ["ok"], "source": "chat", "sha": self.SHA}).status_code, 200)
        self.assertIsNotNone(self._parked())
        self.assertEqual(self._parked()["verdict"], "hold")


class TestNoFakeDirectories(unittest.TestCase):
    """Verify that test execution does not create /fake/repo-* directories."""

    def test_no_fake_repo_directories_created(self):
        """After running pending verdict tests, verify no /fake/repo-* directories exist in working tree."""
        # Run the pending verdict tests
        suite = unittest.TestLoader().loadTestsFromTestCase(TestPendingVerdicts)
        runner = unittest.TextTestRunner(verbosity=0)
        result = runner.run(suite)
        self.assertTrue(result.wasSuccessful(), f"Tests failed: {result.failures}")

        # Check working tree for /fake/repo-* directories
        working_tree = Path(".").resolve()
        fake_dirs = list(working_tree.glob("**/fake/repo-*"))
        self.assertEqual(
            fake_dirs, [],
            f"Found unexpected /fake/repo-* directories: {[str(d) for d in fake_dirs]}"
        )


class TestPermissionErrorHandling(unittest.TestCase):
    """Verify PermissionError is handled gracefully."""

    def test_pending_verdict_with_unwritable_dir(self):
        """When queue dir is unwritable, store_pending_verdict should handle gracefully."""
        with tempfile.TemporaryDirectory() as tmp:
            queue_dir = Path(tmp) / "unwritable"
            queue_dir.mkdir()
            # Make directory read-only
            queue_dir.chmod(0o555)

            try:
                # This should raise or handle the error, not crash
                with self.assertRaises((PermissionError, OSError)):
                    bvp.store_pending_verdict(str(queue_dir), "test-branch", "sha123", "merge", [], "manual")
            finally:
                # Restore permissions for cleanup
                queue_dir.chmod(0o755)

    def test_apply_pending_verdicts_with_unreadable_pending_dir(self):
        """When pending dir exists but is unreadable, apply_pending_verdicts should handle gracefully."""
        with tempfile.TemporaryDirectory() as tmp:
            queue_dir = Path(tmp)
            pending_dir = queue_dir / "pending_verdicts"
            pending_dir.mkdir()

            # Create a pending file
            (pending_dir / "test_branch.json").write_text('{"branch": "test", "headSha": "abc123"}')

            # Make pending dir unreadable
            pending_dir.chmod(0o000)

            try:
                # This should handle the error gracefully
                def mock_list_unmerged_branches(force=False):
                    return []

                # Should not raise, just skip unreadable files
                bvp.apply_pending_verdicts(
                    str(queue_dir),
                    "/fake/repo",
                    mock_list_unmerged_branches,
                    run_git,
                    bv,
                )
            finally:
                # Restore permissions for cleanup
                pending_dir.chmod(0o755)


if __name__ == "__main__":
    unittest.main()
