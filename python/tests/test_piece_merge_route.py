"""FF-5: the merge gate judges a piece branch by ITS piece's readyToMerge, not the whole hub's."""
import os
import json
import sys
import tempfile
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


_DEFAULT_PIPELINE_DIR = tempfile.mkdtemp()


def _fake_app(branches, pipeline_dir=None):
    app = types.ModuleType("app")
    app._branch_cache_lock = threading.Lock()
    app._branch_fetch_state = {"at": 1.0}
    app.list_unmerged_branches = lambda force=False: branches
    app.get_pipeline_dir = lambda: pipeline_dir or _DEFAULT_PIPELINE_DIR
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

    def test_waived_abandoned_piece_does_not_own_the_branch(self):
        pieces = [{"id": "p4", "status": "abandoned", "phase": "abandoned", "dependsOn": [], "readyToMerge": False}]
        hub = _hub("coordinating", pieces, {"p4": "agent/h"}, True)
        hub["abandonedPiecesWaived"] = True
        branches = [{"branch": "agent/h", "mainBranch": "main", "hub": hub}]
        ctx = self._authorize("agent/h", branches)
        self.assertEqual(ctx["skippedWaivedPieces"], ["p4"])

    def test_live_unready_piece_still_refuses_beside_waived_abandoned_piece(self):
        pieces = [
            {"id": "p4", "status": "abandoned", "phase": "abandoned", "dependsOn": [], "readyToMerge": False},
            {"id": "p3", "status": "pending-merge", "phase": "drafting", "dependsOn": [], "readyToMerge": False},
        ]
        hub = _hub("coordinating", pieces, {"p4": "agent/h", "p3": "agent/h"}, False)
        hub["abandonedPiecesWaived"] = True
        branches = [{"branch": "agent/h", "mainBranch": "main", "hub": hub}]
        with self.assertRaises(PermissionError) as cm:
            self._authorize("agent/h", branches)
        self.assertIn("piece p3", str(cm.exception))
        self.assertNotIn("piece p4", str(cm.exception))

    def test_abandoned_piece_not_waived_still_refuses(self):
        pieces = [{"id": "p4", "status": "abandoned", "phase": "abandoned", "dependsOn": [], "readyToMerge": False}]
        hub = _hub("coordinating", pieces, {"p4": "agent/h"}, False)
        branches = [{"branch": "agent/h", "mainBranch": "main", "hub": hub}]
        with self.assertRaises(PermissionError) as cm:
            self._authorize("agent/h", branches)
        self.assertIn("piece p4", str(cm.exception))

    def test_skipped_waived_piece_writes_history_event(self):
        root = tempfile.mkdtemp()
        os.makedirs(os.path.join(root, 'queue', 'coordinating'))
        pieces = [{'id': 'p4', 'status': 'abandoned', 'phase': 'abandoned', 'dependsOn': [], 'readyToMerge': False}]
        hub = _hub('coordinating', pieces, {'p4': 'agent/h'}, True)
        hub['abandonedPiecesWaived'] = True
        hub_file = os.path.join(root, 'queue', 'coordinating', 'hub-x.json')
        with open(hub_file, 'w', encoding='utf-8') as f:
            json.dump(hub, f)
        branches = [{'branch': 'agent/h', 'mainBranch': 'main', 'hub': hub}]
        with mock.patch.dict(sys.modules, {'app': _fake_app(branches, root)}):
            p1._validate_and_authorize_merge('/repo', 'agent/h', False, None)
        with open(hub_file, encoding='utf-8') as f:
            rec = json.load(f)
        self.assertEqual(rec['history'][-1]['stage'], 'waived-abandoned-skipped-by-merge-gate')
        self.assertIn('p4', rec['history'][-1]['detail'])


if __name__ == "__main__":
    unittest.main()
