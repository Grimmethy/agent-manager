"""patch_verdict_cache must refuse a patch when the caller's scope or head SHA does not match the cached entry."""
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import app  # noqa: E402
import branch_projects as bp  # noqa: E402


class PatchVerdictCacheTests(unittest.TestCase):
    def setUp(self):
        with bp._lock:
            bp._state["cache"].clear()
            bp._state["cache"]["/repo"] = {
                "at": 123.0,
                "branches": [{"branch": "agent/x", "headSha": "abc", "verdict": None, "stale": True}],
                "error": None,
                "pipelineDir": "/pipe",
            }
        self.scope = {"repoRoot": "/repo", "pipelineDir": "/pipe", "label": "p"}

    def _row(self):
        return bp._state["cache"]["/repo"]["branches"][0]

    def test_matching_scope_and_sha_patches(self):
        err = bp.patch_verdict_cache(self.scope, "agent/x", "merge", ["ok"], "abc")
        self.assertIsNone(err)
        self.assertEqual(self._row()["verdict"], "merge")
        self.assertEqual(self._row()["reasons"], ["ok"])
        self.assertFalse(self._row()["stale"])
        self.assertEqual(bp._state["cache"]["/repo"]["at"], 0.0)

    def test_mismatched_pipeline_dir_is_refused(self):
        scope = dict(self.scope, pipelineDir="/other")
        err = bp.patch_verdict_cache(scope, "agent/x", "merge", [], "abc")
        self.assertIsNotNone(err)
        self.assertIsNone(self._row()["verdict"])
        self.assertTrue(self._row()["stale"])

    def test_mismatched_head_sha_is_refused(self):
        err = bp.patch_verdict_cache(self.scope, "agent/x", "merge", [], "def")
        self.assertIsNotNone(err)
        self.assertIsNone(self._row()["verdict"])
        self.assertTrue(self._row()["stale"])


def _restore_home_cache(saved):
    with app._branch_cache_lock:
        app._branch_cache.clear()
        app._branch_cache.update(saved)


class HomePatchTests(unittest.TestCase):
    """patch_verdict_cache(None, ...) patches the ACTIVE project's list, the one app.py caches in _branch_cache."""

    def setUp(self):
        with app._branch_cache_lock:
            saved = dict(app._branch_cache)
            app._branch_cache.clear()
            app._branch_cache.update({"at": time.time(), "filled": True,
                                      "branches": [{"branch": "agent/x", "headSha": "abc", "verdict": None, "stale": True}]})
        self.addCleanup(_restore_home_cache, saved)

    def _row(self):
        with app._branch_cache_lock:
            return app._branch_cache["branches"][0]

    def test_home_matching_head_patches_home_row(self):
        err = bp.patch_verdict_cache(None, "agent/x", "merge", ["ok"], "abc")
        self.assertIsNone(err)
        self.assertEqual(self._row()["verdict"], "merge")
        self.assertEqual(self._row()["reasons"], ["ok"])
        self.assertFalse(self._row()["stale"])

    def test_home_mismatched_head_changes_nothing(self):
        err = bp.patch_verdict_cache(None, "agent/x", "merge", [], "def")
        self.assertIsNotNone(err)
        self.assertIsNone(self._row()["verdict"])
        self.assertTrue(self._row()["stale"])


class HomeRouteTests(unittest.TestCase):
    """POST the verdict through the Flask test client for a home-project branch with a fresh cached list."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.q = Path(tmp.name)
        with app._branch_cache_lock:
            saved = dict(app._branch_cache)
            app._branch_cache.clear()
            app._branch_cache.update({"at": time.time(), "filled": True,
                                      "branches": [{"branch": "agent/x", "headSha": "sha-A", "verdict": None, "stale": True, "mainBranch": "master"}]})
        self.addCleanup(_restore_home_cache, saved)
        self.client = app.app.test_client()
        patches = {
            "get_active_repo_root": mock.patch.object(app, "get_active_repo_root", return_value="/repo"),
            "queue_dir": mock.patch.object(app, "queue_dir", return_value=self.q),
            "_run_git": mock.patch.object(app, "_run_git", return_value=""),
            "get_hub_data_provider": mock.patch.object(app, "get_hub_data_provider", return_value=mock.Mock(hub_for_branch=lambda *a, **k: None)),
            "build": mock.patch.object(app, "_list_unmerged_branches_uncached"),
            "invalidate": mock.patch.object(app, "_invalidate_branch_cache"),
        }
        self.mocks = {}
        for name, p in patches.items():
            self.mocks[name] = p.start()
            self.addCleanup(p.stop)

    def post(self, body):
        return self.client.post("/api/git/branches/agent/x/verdict", json=body)

    def test_home_verdict_patches_home_row_without_list_build(self):
        r = self.post({"verdict": "merge", "reasons": ["ok"], "source": "manual", "sha": "sha-A"})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self.assertTrue(r.get_json()["succeeded"])
        with app._branch_cache_lock:
            row = app._branch_cache["branches"][0]
        self.assertEqual(row["verdict"], "merge")
        self.mocks["build"].assert_not_called()
        self.mocks["invalidate"].assert_not_called()

    def test_patch_exception_falls_back_to_invalidate(self):
        with mock.patch.object(bp, "patch_verdict_cache", side_effect=RuntimeError("boom")):
            r = self.post({"verdict": "merge", "reasons": [], "source": "manual", "sha": "sha-A"})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self.assertTrue(r.get_json()["succeeded"])
        self.mocks["invalidate"].assert_called_once_with(refetch=False)


if __name__ == "__main__":
    unittest.main()
