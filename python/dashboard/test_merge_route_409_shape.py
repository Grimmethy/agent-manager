"""Verifies that every 409 path on POST /api/git/branches/<branch>/merge returns a
JSON body carrying a non-empty `reason` key, and that the apply-lock text matches the
UI's expected wording.

This is the merge-route counterpart to test_git_merge_endpoint_gates.py: that file pins
gate behavior (which gate fires, in what order); this file pins the RESPONSE SHAPE
(every refusal carries a human-readable reason the UI can display).

Run: .venv/bin/python -m unittest python.dashboard.test_merge_route_409_shape -v
"""
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402

BRANCH = "agent/adhoc-409-shape-probe-1790000000000"
SIBLING = "agent/adhoc-409-shape-sibling-1790000000001"


def _branch(**extra):
    return {"branch": BRANCH, "title": "409 shape probe", "mainBranch": "main", "taskId": BRANCH.removeprefix("agent/"), **extra}


def _unfinished_hub():
    return {"id": "hub-y", "readyToMerge": False, "progress": {"done": 2, "total": 4}, "integrationGate": {}}


class TestMergeRoute409Shape(unittest.TestCase):
    def setUp(self):
        self.client = __import__("gate_test_support").client(self)
        self._patches = []

    def tearDown(self):
        for p in self._patches:
            p.stop()

    def _patch(self, name, **kw):
        p = mock.patch.object(app, name, **kw)
        self._patches.append(p)
        return p.start()

    def _setup(self, branches, repo_root="/tmp/409-shape-probe-repo"):
        self._patch("get_active_repo_root", return_value=repo_root)
        self._patch("list_unmerged_branches", return_value=branches)
        import merge_gate_rows  # the gate reads its rows here, not from the whole list
        p = mock.patch.object(merge_gate_rows, "merge_gate_rows", return_value=(branches, 0.0))
        self._patches.append(p)
        p.start()

    def _post(self, **kw):
        return self.client.post(f"/api/git/branches/{BRANCH.replace('/', '%2F')}/merge", **kw)

    def _assert_409_has_reason(self, res, label):
        """Every 409 on this route must return JSON with a non-empty reason key."""
        self.assertEqual(res.status_code, 409, f"{label}: expected 409, got {res.status_code}")
        self.assertEqual(
            res.headers.get("Content-Type", "").split(";")[0].strip(),
            "application/json",
            f"{label}: expected JSON content-type",
        )
        body = res.get_json()
        self.assertIsInstance(body, dict, f"{label}: body must be JSON object")
        self.assertIn("reason", body, f"{label}: body must carry a 'reason' key")
        self.assertTrue(
            isinstance(body["reason"], str) and body["reason"].strip(),
            f"{label}: 'reason' must be a non-empty string, got {body.get('reason')!r}",
        )

    def test_sibling_conflict_409_carries_reason(self):
        self._setup([_branch(hubSiblingConflicts=[SIBLING]), {"branch": SIBLING}])
        res = self._post()
        self._assert_409_has_reason(res, "sibling-conflict")

    def test_unfinished_hub_409_carries_reason(self):
        self._setup([_branch(hub=_unfinished_hub())])
        res = self._post()
        self._assert_409_has_reason(res, "unfinished-hub")

    def test_force_bypasses_gates_reaches_lock_409_carries_reason(self):
        self._setup(
            [_branch(hubSiblingConflicts=[SIBLING], hub=_unfinished_hub()), {"branch": SIBLING}],
        )
        self._patch("_acquire_apply_lock", side_effect=RuntimeError("busy"))
        res = self._post(json={"force": True})
        self._assert_409_has_reason(res, "apply-lock-force")

    def test_apply_lock_text_matches_ui_wording(self):
        """The apply-lock 409 must carry the exact text the UI displays to the owner.
        Kept as a separate assertion so the wording change is visible in git history."""
        self._setup([_branch()])
        self._patch("_acquire_apply_lock", side_effect=RuntimeError("held by another process"))
        res = self._post()
        body = res.get_json()
        self.assertEqual(
            body["reason"],
            "the pipeline is mid-apply, try again in a few seconds",
            "apply-lock text must match the UI contract exactly",
        )


if __name__ == "__main__":
    unittest.main()
