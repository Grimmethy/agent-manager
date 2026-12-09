"""A coordinating hub is found from any of its per-sub-task piece branches, not only its own `branch`.

Run: python -m pytest python/dashboard/test_hub_for_piece_branch.py -q
"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402


class TestHubForPieceBranch(unittest.TestCase):
    def setUp(self):
        self._old_env = os.environ.get("AGENT_MANAGER_HUB_INDEX")
        os.environ["AGENT_MANAGER_HUB_INDEX"] = "false"
        self._tmp = tempfile.TemporaryDirectory()
        self.qdir = Path(self._tmp.name) / "queue"
        coord = self.qdir / "coordinating"
        coord.mkdir(parents=True)
        hub = {
            "id": "hub-piece-branches",
            "hubLabel": "HUB0935",
            "title": "HUB0935 · piece branches",
            "source": "manual",
            "domain": "adhoc",
            "subTasks": [
                {"id": "piece-task-a", "title": "piece a", "status": "built", "branch": "agent/piece-a"},
                {"id": "piece-task-b", "title": "piece b", "status": "pending", "branch": "agent/piece-b"},
            ],
        }
        (coord / "hub-piece-branches.json").write_text(json.dumps(hub), encoding="utf-8")

    def tearDown(self):
        if self._old_env is None:
            os.environ.pop("AGENT_MANAGER_HUB_INDEX", None)
        else:
            os.environ["AGENT_MANAGER_HUB_INDEX"] = self._old_env
        self._tmp.cleanup()

    def test_both_piece_branches_resolve_to_the_same_hub(self):
        a = app._hub_for_branch(self.qdir, "agent/piece-a", [])
        b = app._hub_for_branch(self.qdir, "agent/piece-b", [])
        self.assertIsNotNone(a)
        self.assertIsNotNone(b)
        self.assertEqual(a["id"], "hub-piece-branches")
        self.assertEqual(a["id"], b["id"])

    def test_unrelated_branch_still_returns_none(self):
        self.assertIsNone(app._hub_for_branch(self.qdir, "agent/unrelated", []))


if __name__ == "__main__":
    unittest.main()
