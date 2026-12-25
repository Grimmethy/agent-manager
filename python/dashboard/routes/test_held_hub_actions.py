"""Held-hub route history events must be on disk after the route returns.

Route tests through app.test_client(). The queue dir is a temporary directory, never the real queue.
"""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent.parent))

import app as dash_app
from hub_record import load_hub_record, write_hub_record

HUB_ID = "HUB0001"


class HeldHubHistoryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.qdir = Path(tmp.name) / "queue"
        self.qdir.mkdir(parents=True)
        prev = dash_app.app.config.get("QDIR")
        dash_app.app.config["QDIR"] = self.qdir
        self.addCleanup(lambda: dash_app.app.config.__setitem__("QDIR", prev))
        self.client = dash_app.app.test_client()

    def _seed(self, pieces, **extra):
        hub = {
            "id": HUB_ID,
            "state": "coordinating",
            "source": "manual",
            "readyToMerge": False,
            "pieces": pieces,
            "history": [],
        }
        hub.update(extra)
        write_hub_record(HUB_ID, hub, self.qdir)

    def _reload(self):
        return load_hub_record(HUB_ID, self.qdir)

    def test_retire_event_persisted_to_disk(self):
        self._seed([{"id": "p1", "status": "open"}])
        resp = self.client.post("/api/held-hub/retire", json={
            "repo": "/tmp/repo", "hubId": HUB_ID, "pieceId": "p1",
            "reason": "not needed", "status": "retired",
        })
        self.assertEqual(resp.status_code, 200)
        events = [e["event"] for e in self._reload()["history"]]
        self.assertIn("hub_piece_retired", events)

    def test_merge_built_event_persisted_to_disk(self):
        self._seed([{"id": "p1", "status": "built"}])
        resp = self.client.post("/api/held-hub/merge-built", json={
            "repo": "/tmp/repo", "hubId": HUB_ID,
        })
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json()["merged"], 1)
        events = [e["event"] for e in self._reload()["history"]]
        self.assertIn("hub_merged_partial", events)

    def test_discard_event_persisted_to_disk(self):
        # A held hub has no branch, so discard() can never pass the real held check
        # with a branch set. Patch the check so the event write path is exercised.
        self._seed([], branch="agent/x", match="x")
        with mock.patch("routes.held_hub_actions.hub_child_is_held", return_value=True), \
                mock.patch("routes.held_hub_actions.discard_branch"):
            resp = self.client.post("/api/held-hub/discard", json={
                "repo": "/tmp/repo", "hubId": HUB_ID, "confirm": "yes",
            })
        self.assertEqual(resp.status_code, 200)
        events = [e["event"] for e in self._reload()["history"]]
        self.assertIn("hub_discarded", events)


if __name__ == "__main__":
    unittest.main()
