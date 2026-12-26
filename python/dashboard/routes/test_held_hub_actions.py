"""Held-hub route history events must be on disk after the route returns.

Route tests through app.test_client(). The queue dir is a temporary directory, never the real queue.
"""
import os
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
        # Every existing test posts repo /tmp/repo; treat it as the one registered project root.
        registry = mock.patch("routes.held_hub_actions._registered_project_roots",
                              return_value=[os.path.realpath("/tmp/repo")])
        registry.start()
        self.addCleanup(registry.stop)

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

    def test_retire_persists_piece_record_and_detail(self):
        self._seed([{"id": "p1", "status": "open"}, {"id": "p2", "status": "open"}])
        resp = self.client.post("/api/held-hub/retire", json={
            "repo": "/tmp/repo", "hubId": HUB_ID, "pieceId": "p1",
            "reason": "not needed", "status": "retired",
        })
        self.assertEqual(resp.status_code, 200)
        hub = self._reload()
        by_id = {p["id"]: p for p in hub["pieces"]}
        self.assertEqual(by_id["p1"]["retired"]["reason"], "not needed")
        self.assertEqual(by_id["p1"]["retired"]["status"], "retired")
        self.assertNotIn("retired", by_id["p2"])
        self.assertEqual(by_id["p2"]["status"], "open")
        events = [e for e in hub["history"] if e["event"] == "hub_piece_retired"]
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["detail"], {
            "repo": "/tmp/repo", "hubId": HUB_ID, "pieceId": "p1", "reason": "not needed",
        })

    def test_merge_built_persists_statuses_and_count(self):
        self._seed([
            {"id": "p1", "status": "built"},
            {"id": "p2", "status": "built"},
            {"id": "p3", "status": "open"},
        ])
        resp = self.client.post("/api/held-hub/merge-built", json={
            "repo": "/tmp/repo", "hubId": HUB_ID,
        })
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json()["merged"], 2)
        hub = self._reload()
        by_id = {p["id"]: p for p in hub["pieces"]}
        for pid in ("p1", "p2"):
            self.assertEqual(by_id[pid]["status"], "merged")
            self.assertTrue(by_id[pid].get("merged_at"))
        self.assertEqual(by_id["p3"]["status"], "open")
        self.assertNotIn("merged_at", by_id["p3"])
        events = [e for e in hub["history"] if e["event"] == "hub_merged_partial"]
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["detail"]["mergedCount"], 2)

    def test_not_held_hub_returns_409_and_writes_nothing(self):
        self._seed([{"id": "p1", "status": "built"}])
        bodies = {
            "/api/held-hub/retire": {
                "repo": "/tmp/repo", "hubId": HUB_ID, "pieceId": "p1",
                "reason": "r", "status": "retired",
            },
            "/api/held-hub/merge-built": {"repo": "/tmp/repo", "hubId": HUB_ID},
            "/api/held-hub/discard": {
                "repo": "/tmp/repo", "hubId": HUB_ID, "confirm": "yes",
            },
        }
        with mock.patch("routes.held_hub_actions.hub_child_is_held", return_value=False), \
                mock.patch("routes.held_hub_actions.discard_branch") as discard_mock:
            for path, body in bodies.items():
                with self.subTest(path=path):
                    resp = self.client.post(path, json=body)
                    self.assertEqual(resp.status_code, 409)
                    hub = self._reload()
                    self.assertEqual(hub["history"], [])
                    self.assertEqual(hub["pieces"], [{"id": "p1", "status": "built"}])
            discard_mock.assert_not_called()

    def test_discard_requires_confirm_yes(self):
        self._seed([], branch="agent/x", match="x")
        with mock.patch("routes.held_hub_actions.hub_child_is_held", return_value=True), \
                mock.patch("routes.held_hub_actions.discard_branch") as discard_mock:
            for case in ("no", None):
                with self.subTest(confirm=case):
                    body = {"repo": "/tmp/repo", "hubId": HUB_ID}
                    if case is not None:
                        body["confirm"] = case
                    resp = self.client.post("/api/held-hub/discard", json=body)
                    self.assertEqual(resp.status_code, 400)
            discard_mock.assert_not_called()
        events = [e["event"] for e in self._reload()["history"]]
        self.assertNotIn("hub_discarded", events)

    def _post_discard(self, repo):
        with mock.patch("routes.held_hub_actions.hub_child_is_held", return_value=True):
            with mock.patch("routes.held_hub_actions.discard_branch") as discard_mock:
                resp = self.client.post("/api/held-hub/discard", json={
                    "repo": repo, "hubId": HUB_ID, "confirm": "yes",
                })
        return resp, discard_mock

    def test_unregistered_repo_is_refused_and_not_discarded(self):
        self._seed([], branch="agent/x", match="x")
        resp, discard_mock = self._post_discard("/tmp/elsewhere")
        self.assertEqual(resp.status_code, 403)
        discard_mock.assert_not_called()
        events = [e["event"] for e in self._reload()["history"]]
        self.assertNotIn("hub_discarded", events)

    def test_sibling_prefix_and_parent_paths_are_refused(self):
        self._seed([], branch="agent/x", match="x")
        for repo in ("/tmp/repo-evil", "/tmp/repo/../other"):
            with self.subTest(repo=repo):
                resp, discard_mock = self._post_discard(repo)
                self.assertEqual(resp.status_code, 403)
                discard_mock.assert_not_called()

    def test_registered_repo_is_discarded_with_same_arguments(self):
        self._seed([], branch="agent/x", match="x")
        resp, discard_mock = self._post_discard("/tmp/repo")
        self.assertEqual(resp.status_code, 200)
        discard_mock.assert_called_once_with("agent/x", "x", "/tmp/repo", "all", reason="held-discarded")

    def test_empty_or_unreadable_registry_is_refused(self):
        self._seed([], branch="agent/x", match="x")
        for roots in ([], None):
            with self.subTest(roots=roots):
                with mock.patch("routes.held_hub_actions._registered_project_roots", return_value=roots):
                    resp, discard_mock = self._post_discard("/tmp/repo")
                self.assertEqual(resp.status_code, 403)
                discard_mock.assert_not_called()

    def test_missing_field_returns_400_and_writes_nothing(self):
        self._seed([{"id": "p1", "status": "open"}])
        resp = self.client.post("/api/held-hub/retire", json={
            "repo": "/tmp/repo", "hubId": HUB_ID, "pieceId": "p1", "status": "retired",
        })
        self.assertEqual(resp.status_code, 400)
        hub = self._reload()
        self.assertEqual(hub["history"], [])
        self.assertNotIn("retired", hub["pieces"][0])

    def test_retire_not_held_returns_409_and_keeps_piece(self):
        self._seed([{"id": "p1", "status": "open"}])
        with mock.patch("routes.held_hub_actions.hub_child_is_held", return_value=False):
            resp = self.client.post("/api/held-hub/retire", json={
                "repo": "/tmp/repo", "hubId": HUB_ID, "pieceId": "p1",
                "reason": "r", "status": "retired",
            })
        self.assertEqual(resp.status_code, 409)
        hub = self._reload()
        self.assertNotIn("retired", hub["pieces"][0])
        self.assertEqual([e for e in hub["history"] if e["event"] == "hub_piece_retired"], [])

    def test_retire_unknown_piece_returns_404(self):
        self._seed([{"id": "p1", "status": "open"}])
        with mock.patch("routes.held_hub_actions.hub_child_is_held", return_value=True):
            resp = self.client.post("/api/held-hub/retire", json={
                "repo": "/tmp/repo", "hubId": HUB_ID, "pieceId": "nope",
                "reason": "r", "status": "retired",
            })
        self.assertEqual(resp.status_code, 404)
        self.assertNotIn("retired", self._reload()["pieces"][0])

    def test_retire_missing_reason_returns_400(self):
        self._seed([{"id": "p1", "status": "open"}])
        with mock.patch("routes.held_hub_actions.hub_child_is_held", return_value=True):
            resp = self.client.post("/api/held-hub/retire", json={
                "repo": "/tmp/repo", "hubId": HUB_ID, "pieceId": "p1", "status": "retired",
            })
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(resp.get_json()["error"], "reason is required")
        self.assertNotIn("retired", self._reload()["pieces"][0])

    def test_merge_built_counts_and_marks_only_built_pieces(self):
        self._seed([
            {"id": "p1", "status": "built"},
            {"id": "p2", "status": "open"},
            {"id": "p3", "status": "merged"},
            {"id": "p4", "status": "built"},
        ])
        with mock.patch("routes.held_hub_actions.hub_child_is_held", return_value=True):
            resp = self.client.post("/api/held-hub/merge-built", json={
                "repo": "/tmp/repo", "hubId": HUB_ID,
            })
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json()["merged"], 2)
        hub = self._reload()
        by_id = {p["id"]: p for p in hub["pieces"]}
        for pid in ("p1", "p4"):
            self.assertEqual(by_id[pid]["status"], "merged")
            self.assertTrue(by_id[pid].get("merged_at"))
        self.assertEqual(by_id["p2"]["status"], "open")
        self.assertNotIn("merged_at", by_id["p2"])
        self.assertEqual(by_id["p3"]["status"], "merged")
        self.assertNotIn("merged_at", by_id["p3"])
        events = [e for e in hub["history"] if e["event"] == "hub_merged_partial"]
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["detail"]["mergedCount"], 2)

    def test_discard_yes_calls_discard_branch_once(self):
        self._seed([], branch="agent/x", match="x")
        with mock.patch("routes.held_hub_actions.hub_child_is_held", return_value=True), \
                mock.patch("routes.held_hub_actions.discard_branch") as discard_mock:
            resp = self.client.post("/api/held-hub/discard", json={
                "repo": "/tmp/repo", "hubId": HUB_ID, "confirm": "yes",
            })
        self.assertEqual(resp.status_code, 200)
        discard_mock.assert_called_once()
        events = [e["event"] for e in self._reload()["history"]]
        self.assertIn("hub_discarded", events)


if __name__ == "__main__":
    unittest.main()
