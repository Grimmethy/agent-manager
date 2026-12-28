"""Tests for the ?project=all and ?project=<id> params on /api/git/unmerged-branches.

Verifies the project=all and notices wiring added in step 2 of the unmerged-branches
project-filter-and-repo-chip FF. Run: python3 -m pytest python/dashboard/tests/test_unmerged_branches_project_param.py -q

The route depends on app.list_unmerged_branches and branch_projects; we mock both so the
test does not need real git repos or a registered-projects registry.
"""
import json
import os
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

# Build a fake `app` module that the route lazily imports.
_fake_app = types.ModuleType("app")
_fake_app.list_unmerged_branches = lambda force=False, stale_ok=False: [
    {"branch": "feat-A", "project": {"label": "active", "repoRoot": "/active", "active": True}, "headSha": "aaa"},
]
_fake_app._branch_cache = {"at": 0}
_fake_app._branch_cache_lock = type("Lock", (), {"__enter__": lambda s: None, "__exit__": lambda s, *a: None})()
_fake_app._invalidate_branch_cache = lambda refetch=False: None
_fake_app.branch_list_refreshing = lambda: False
_fake_app.get_active_repo_root = lambda: "/active"
sys.modules["app"] = _fake_app

# Build a fake `branch_projects` module.
_fake_bp = types.ModuleType("branch_projects")
_fake_bp.combined_branches_with_notices = lambda branches, active_root: (
    branches + [{"branch": "feat-B", "project": {"label": "other", "repoRoot": "/other", "active": False}, "headSha": "bbb"}],
    [],
    [],
)
_fake_bp.combined_branches = lambda branches, active_root: (
    branches + [{"branch": "feat-B", "project": {"label": "other", "repoRoot": "/other", "active": False}, "headSha": "bbb"}],
    [],
)
_fake_bp.scan_status = lambda: {"pending": [], "errors": []}
_fake_bp.expire_all = lambda: None
_fake_bp.registered_projects = lambda active_root: [
    {"label": "active", "repoRoot": "/active", "pipelineDir": "/active", "active": True},
    {"label": "other", "repoRoot": "/other", "pipelineDir": "/other", "active": False},
]
_fake_bp.find_cached_other_project_branch = lambda scope, branch: None
_fake_bp.request_refresh = lambda root: None
_fake_bp._lock = type("Lock", (), {"__enter__": lambda s: None, "__exit__": lambda s, *a: None})()
_fake_bp._state = {"cache": {}}
_fake_bp._enqueue_locked = lambda *a: None
_fake_bp._ensure_thread_locked = lambda: None
sys.modules["branch_projects"] = _fake_bp

# Mock branch_kick to avoid side effects.
_fake_bk = types.ModuleType("branch_kick")
_fake_bk.kick = lambda invalidate, expire: None
sys.modules["branch_kick"] = _fake_bk

from flask import Flask  # noqa: E402
from routes.pipeline_1_more import pipeline_1_more_bp  # noqa: E402


class UnmergedBranchesProjectParamTests(unittest.TestCase):
    def setUp(self):
        self.app = Flask(__name__)
        self.app.register_blueprint(pipeline_1_more_bp)
        self.client = self.app.test_client()

    def test_projects_all_returns_combined_branches_with_notices(self):
        resp = self.client.get("/api/git/unmerged-branches?projects=all")
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertIn("branches", data)
        self.assertIn("notices", data)
        self.assertIn("scan", data)
        labels = [b["project"]["label"] for b in data["branches"]]
        self.assertIn("active", labels)
        self.assertIn("other", labels)

    def test_project_all_same_as_projects_all(self):
        resp = self.client.get("/api/git/unmerged-branches?project=all")
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertIn("branches", data)
        self.assertIn("notices", data)
        labels = [b["project"]["label"] for b in data["branches"]]
        self.assertIn("active", labels)
        self.assertIn("other", labels)

    def test_unknown_project_returns_404_with_error_and_project(self):
        resp = self.client.get("/api/git/unmerged-branches?project=nope")
        self.assertEqual(resp.status_code, 404)
        data = resp.get_json()
        self.assertIn("error", data)
        self.assertIn("project", data)
        self.assertEqual(data["project"], "nope")

    def test_no_param_returns_active_only(self):
        resp = self.client.get("/api/git/unmerged-branches")
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertIn("branches", data)
        labels = [b["project"]["label"] for b in data["branches"]]
        self.assertEqual(labels, ["active"])

    def test_active_project_id_returns_all_active_rows(self):
        # The active repo's id must return the full active list, tagged with that project, not just the first row
        # and not the other-projects cache (which has no entry for the active repo).
        two_active = lambda force=False, stale_ok=False: [
            {"branch": "feat-A", "project": {"label": "active", "repoRoot": "/active", "active": True}, "headSha": "aaa"},
            {"branch": "feat-C", "project": {"label": "active", "repoRoot": "/active", "active": True}, "headSha": "ccc"},
        ]
        with patch.object(_fake_app, "list_unmerged_branches", two_active):
            resp = self.client.get("/api/git/unmerged-branches?project=active")
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertEqual([b["branch"] for b in data["branches"]], ["feat-A", "feat-C"])
        for b in data["branches"]:
            self.assertEqual(b["project"]["label"], "active")
            self.assertTrue(b["project"]["active"])

    def test_single_active_project_excludes_other_project_branches(self):
        resp = self.client.get("/api/git/unmerged-branches?project=active")
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertEqual([b["branch"] for b in data["branches"]], ["feat-A"])
        self.assertNotIn("feat-B", [b["branch"] for b in data["branches"]])

    def test_single_other_project_returns_only_its_cached_branches(self):
        other_row = {"branch": "feat-B", "project": {"label": "other", "repoRoot": "/other", "active": False}, "headSha": "bbb"}
        with patch.dict(_fake_bp._state, {"cache": {"/other": {"branches": [other_row]}}}):
            resp = self.client.get("/api/git/unmerged-branches?project=other")
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertEqual([b["branch"] for b in data["branches"]], ["feat-B"])
        for b in data["branches"]:
            self.assertEqual(b["project"]["label"], "other")
            self.assertFalse(b["project"]["active"])
        self.assertIn("notices", data)
        self.assertIsInstance(data["notices"], list)

    def test_single_other_project_excludes_active_branches(self):
        other_row = {"branch": "feat-B", "project": {"label": "other", "repoRoot": "/other", "active": False}, "headSha": "bbb"}
        with patch.dict(_fake_bp._state, {"cache": {"/other": {"branches": [other_row]}}}):
            resp = self.client.get("/api/git/unmerged-branches?project=other")
        self.assertEqual(resp.status_code, 200)
        names = [b["branch"] for b in resp.get_json()["branches"]]
        self.assertNotIn("feat-A", names)

    def test_single_project_response_has_branches_and_notices_keys(self):
        resp = self.client.get("/api/git/unmerged-branches?project=active")
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertIn("branches", data)
        self.assertIn("notices", data)
        self.assertIsInstance(data["notices"], list)
        self.assertNotIn("scan", data)

    def test_notices_key_present_even_when_empty(self):
        resp = self.client.get("/api/git/unmerged-branches")
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertIn("notices", data)
        self.assertIsInstance(data["notices"], list)


if __name__ == "__main__":
    unittest.main()
