"""FF-5: the merge gate judges a piece branch by ITS piece's readyToMerge, not the whole hub's."""
import os
import sys
import threading
import types
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
DASHBOARD = os.path.normpath(os.path.join(HERE, "..", "dashboard"))
if DASHBOARD not in sys.path:
    sys.path.insert(0, DASHBOARD)

# flask is not needed to exercise the merge gate; stub it so the route module imports.
sys.modules.setdefault("flask", mock.MagicMock())
from routes import pipeline_1_more as p1  # noqa: E402


def _fake_app(branches):
    app = types.ModuleType("app")
    app._branch_cache_lock = threading.Lock()
    app._branch_fetch_state = {"at": 1.0}
    app.list_unmerged_branches = lambda force=False: branches
    return app


def _hub(state, pieces, piece_branches, ready):
    return {
        "id": "hub-x",
        "state": state,
        "readyToMerge": ready,
        "progress": {"done": 0, "total": len(pieces)},
        "pieceBranches": piece_branches,
        "subTasks": pieces,
    }


class PieceMergeGateTests(unittest.TestCase):
    def _authorize(self, branch, branches, force=False):
        with mock.patch.dict(sys.modules, {"app": _fake_app(branches)}):
            return p1._validate_and_authorize_merge("/repo", branch, force, None)

    def test_ready_piece_merges_while_hub_is_coordinating(self):
        pieces = [
            {"id": "p1", "phase": "built", "dependsOn": [], "readyToMerge": True},
            {"id": "p2", "phase": "drafting", "dependsOn": ["p1"], "readyToMerge": False},
        ]
        hub = _hub("coordinating", pieces, {"p1": "agent/p1", "p2": "agent/p2"}, False)
        branches = [{"branch": "agent/p1", "mainBranch": "main", "hub": hub}]
        ctx = self._authorize("agent/p1", branches)
        self.assertEqual(ctx["match"]["branch"], "agent/p1")

    def test_unready_piece_refused_and_prerequisite_named(self):
        pieces = [
            {"id": "p1", "phase": "drafting", "dependsOn": [], "readyToMerge": False},
            {"id": "p2", "phase": "drafting", "dependsOn": ["p1"], "readyToMerge": False},
        ]
        hub = _hub("coordinating", pieces, {"p1": "agent/p1", "p2": "agent/p2"}, False)
        branches = [{"branch": "agent/p2", "mainBranch": "main", "hub": hub}]
        with self.assertRaises(PermissionError) as cm:
            self._authorize("agent/p2", branches)
        self.assertIn("p1", str(cm.exception))
        # force never skips a piece's readiness gate
        with self.assertRaises(PermissionError):
            self._authorize("agent/p2", branches, force=True)

    def test_single_branch_hub_keeps_whole_hub_gate(self):
        hub = _hub("coordinating", [], {}, False)
        branches = [{"branch": "agent/solo", "mainBranch": "main", "hub": hub}]
        with self.assertRaises(PermissionError) as cm:
            self._authorize("agent/solo", branches)
        self.assertIn("not finished", str(cm.exception))
        ctx = self._authorize("agent/solo", branches, force=True)
        self.assertEqual(ctx["match"]["branch"], "agent/solo")


if __name__ == "__main__":
    unittest.main()
