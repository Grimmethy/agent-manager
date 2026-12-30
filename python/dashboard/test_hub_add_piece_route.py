"""POST /api/hub/<hubRecordId>/pieces: adding a follow-up piece to a coordinating hub (2026-10-31, HUB0295-05).

Real Flask app, real queue files in a temp dir, and the real src/hub-add-piece.js run as the route's subprocess. The behaviour that matters: after a
piece is added the hub is NOT ready to merge until that piece is built (`_summarize_hub` reads the same `subTasks` list).

Run: .venv/bin/python -m unittest python.dashboard.test_hub_add_piece_route -v
"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402

BRANCH = "agent/decompose-adhoc-big-task-111"


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data), encoding="utf-8")


class HubAddPieceRoute(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.pipeline = Path(self.tmp.name)
        self.q = self.pipeline / "queue"
        subs = []
        for i in (1, 2, 3):
            cid = f"HUB0900-0{i}-piece-{i}"
            rec = {"id": cid, "domain": "adhoc", "source": "manual", "title": f"HUB0900 · {i}/3 · piece {i}",
                   "promptContext": {"rawText": f"piece {i}", "decomposedFrom": "adhoc-big-task-111"},
                   "stacked": {"branch": BRANCH, "seq": i, "total": 3}}
            write(self.q / "done" / f"{cid}.json", rec)
            subs.append({"id": cid, "title": rec["title"], "status": "pending-merge", "phase": "built"})
        self.hub = {"id": "adhoc-big-task-111", "title": "Big task", "hubLabel": "HUB0900", "source": "manual", "domain": "adhoc",
                    "subTasks": subs, "history": [], "premiumPriority": True}
        write(self.q / "coordinating" / "adhoc-big-task-111.json", self.hub)
        self.client = app.app.test_client()
        for p in (mock.patch.object(app, "queue_dir", return_value=self.q),
                  mock.patch.object(app, "get_active_repo_root", return_value="/repo")):
            p.start()
            self.addCleanup(p.stop)

    def post(self, body, hub="adhoc-big-task-111"):
        return self.client.post(f"/api/hub/{hub}/pieces", json=body)

    def hub_now(self):
        return json.loads((self.q / "coordinating" / "adhoc-big-task-111.json").read_text())

    def test_a_hub_with_every_piece_built_is_ready_until_a_piece_is_added(self):
        before = app._summarize_hub(self.hub_now(), "coordinating")
        self.assertTrue(before["readyToMerge"])
        r = self.post({"title": "Gate the pool sweep", "rawText": "Do the gate.", "reason": "corrective"})
        self.assertEqual(r.status_code, 200, r.get_json())
        body = r.get_json()
        self.assertEqual((body["ok"], body["total"]), (True, 4))
        after = app._summarize_hub(self.hub_now(), "coordinating")
        self.assertFalse(after["readyToMerge"], "the hub must wait for the added piece")
        self.assertEqual(after["progress"]["total"], 4)
        self.assertEqual(after["subTasks"][-1]["phase"], "open")

    def test_the_piece_is_a_real_stacked_child_on_the_hubs_chain(self):
        r = self.post({"title": "Gate the pool sweep", "rawText": "Do the gate.", "files": ["src/a.js"]})
        child = json.loads((self.q / "adhoc" / f"{r.get_json()['id']}.json").read_text())
        self.assertEqual(child["stacked"], {"branch": BRANCH, "seq": 4, "total": 4})
        self.assertEqual(child["dependsOn"], ["HUB0900-03-piece-3"])
        self.assertTrue(child["premiumPriority"])
        self.assertIn("Files: src/a.js", child["promptContext"]["rawText"])
        self.assertEqual(child["promptContext"]["decomposedFrom"], "adhoc-big-task-111")

    def test_adopt_attaches_an_existing_child(self):
        write(self.q / "adhoc" / "HUB0900-04-hand-filed.json", {
            "id": "HUB0900-04-hand-filed", "title": "hand filed", "promptContext": {"rawText": "x", "decomposedFrom": "adhoc-big-task-111"},
            "stacked": {"branch": BRANCH, "seq": 4, "total": 4}})
        r = self.post({"adopt": "HUB0900-04-hand-filed", "reason": "was filed before this route existed"})
        self.assertEqual(r.status_code, 200, r.get_json())
        self.assertTrue(r.get_json()["adopted"])
        self.assertEqual(self.hub_now()["subTasks"][-1]["id"], "HUB0900-04-hand-filed")
        self.assertFalse(app._summarize_hub(self.hub_now(), "coordinating")["readyToMerge"])

    def test_an_unknown_hub_is_404(self):
        r = self.post({"title": "t", "rawText": "r"}, hub="no-such-hub")
        self.assertEqual(r.status_code, 404)
        self.assertFalse(r.get_json()["ok"])

    def test_bad_bodies_are_400_and_change_nothing(self):
        self.assertEqual(self.client.post("/api/hub/adhoc-big-task-111/pieces", data="nope", content_type="application/json").status_code, 400)
        self.assertEqual(self.post({"title": "only a title"}).status_code, 400)
        self.assertEqual(self.post({"adopt": "  "}).status_code, 400)
        self.assertEqual(len(self.hub_now()["subTasks"]), 3)

    def test_a_refusal_is_409(self):
        hub = self.hub_now()
        hub["mode"] = "file-decompose"
        write(self.q / "coordinating" / "adhoc-big-task-111.json", hub)
        r = self.post({"title": "t", "rawText": "r"})
        self.assertEqual(r.status_code, 409)
        self.assertIn("file-decompose", r.get_json()["error"])

    def test_the_kill_switch_is_409(self):
        with mock.patch.dict(os.environ, {"AGENT_MANAGER_HUB_ADD_PIECE": "false"}):
            r = self.post({"title": "t", "rawText": "r"})
        self.assertEqual(r.status_code, 409)
        self.assertIn("switched off", r.get_json()["error"])
        self.assertEqual(len(self.hub_now()["subTasks"]), 3)

    def test_a_registered_foreign_project_routes_the_piece_to_its_queue(self):
        """POST /api/hub/<id>/pieces with ?project= on a registered non-active project lands the piece
        in that project's queue and hub, not the active one (HUB1112)."""
        import branch_projects
        # Second project: its own pipeline with its own coordinating hub.
        foreign_root = Path(tempfile.mkdtemp(prefix="hub-foreign-"))
        foreign_pipeline = foreign_root / "pipeline"
        foreign_q = foreign_pipeline / "queue"
        foreign_q.mkdir(parents=True, exist_ok=True)
        foreign_hub_id = "foreign-hub-99"
        foreign_hub = {"id": foreign_hub_id, "title": "Foreign hub", "hubLabel": "HUB0999",
                       "source": "manual", "domain": "adhoc", "subTasks": [{"id": "HUB0999-01-dummy", "title": "HUB0999 · 1/1 · dummy", "status": "pending-merge", "phase": "built"}],
                       "history": [], "premiumPriority": False}
        write(foreign_q / "coordinating" / f"{foreign_hub_id}.json", foreign_hub)
        foreign_repo_root = str(foreign_root)

        # Mock registered_projects so the foreign root looks like a registered project.
        fake_registry = [
            {"repoRoot": "/repo", "label": "active"},
            {"repoRoot": foreign_repo_root, "label": "foreign"},
        ]
        fake_scope = {
            "label": "foreign",
            "repoRoot": foreign_repo_root,
            "pipelineDir": str(foreign_pipeline),
            "repoPath": Path(foreign_repo_root),
            "qdir": foreign_q,
        }
        with mock.patch.object(branch_projects, "registered_projects", return_value=[
            {"label": "active", "repoRoot": "/repo", "pipelineDir": str(self.pipeline), "active": True},
            {"label": "foreign", "repoRoot": foreign_repo_root, "pipelineDir": str(foreign_pipeline), "active": False},
        ]), mock.patch.object(branch_projects, "resolve_scope", return_value=fake_scope):
            r = self.client.post(
                f"/api/hub/{foreign_hub_id}/pieces",
                json={"title": "foreign piece", "rawText": "do the foreign thing"},
                query_string={"project": foreign_repo_root},
            )
        self.assertEqual(r.status_code, 200, r.get_json())
        body = r.get_json()
        self.assertTrue(body["ok"])
        # The piece must land in the FOREIGN hub's subTasks, not the active one.
        foreign_hub_data = json.loads((foreign_q / "coordinating" / f"{foreign_hub_id}.json").read_text())
        foreign_ids = [s["id"] for s in foreign_hub_data["subTasks"]]
        self.assertIn(body["id"], foreign_ids)
        active_hub_data = json.loads((self.q / "coordinating" / "adhoc-big-task-111.json").read_text())
        active_ids = [s["id"] for s in active_hub_data["subTasks"]]
        self.assertNotIn(body["id"], active_ids)
        # The child record itself must live in the foreign queue, not the active one.
        child_file = foreign_q / "adhoc" / f"{body['id']}.json"
        self.assertTrue(child_file.exists(), f"child not in foreign queue: {child_file}")

    def test_an_unregistered_project_returns_409_with_reason(self):
        """POST /api/hub/<id>/pieces with ?project= on an unregistered project returns 409 with a reason
        before touching the JS subprocess (HUB1112)."""
        import branch_projects
        with mock.patch.object(branch_projects, "registered_projects", return_value=[
            {"label": "active", "repoRoot": "/repo", "pipelineDir": str(self.pipeline), "active": True},
        ]), mock.patch.object(branch_projects, "resolve_scope", side_effect=LookupError("'bogus-project' is not a registered project")):
            r = self.client.post(
                "/api/hub/adhoc-big-task-111/pieces",
                json={"title": "t", "rawText": "r"},
                query_string={"project": "bogus-project"},
            )
        self.assertEqual(r.status_code, 409)
        body = r.get_json()
        self.assertFalse(body["ok"])
        self.assertIn("reason", body)
        self.assertIn("bogus-project", body["reason"])
        # The hub must be untouched: no child record written, no subTask appended.
        active_hub_data = json.loads((self.q / "coordinating" / "adhoc-big-task-111.json").read_text())
        self.assertEqual(len(active_hub_data["subTasks"]), 3)


if __name__ == "__main__":
    unittest.main()
