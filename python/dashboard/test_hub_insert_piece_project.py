"""POST /api/hub/<hub_id>/insert-piece: project resolution wiring (2026-11-10, HUB1112).

Real Flask app, real queue files in a temp dir, and the real src/hub-add-piece.js run as the route's subprocess. The behaviour that matters: the route calls
_hub_project_for_request to resolve the project from ?project= / body.project, and the piece lands in that project's queue and hub subTasks.

Run: .venv/bin/python -m unittest python.dashboard.test_hub_insert_piece_project -v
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


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data), encoding="utf-8")


class HubInsertPieceProject(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.pipeline = Path(self.tmp.name)
        self.q = self.pipeline / "queue"
        # Create two anchor pieces in adhoc/ (required by the route: anchor must be adhoc/pending/derived).
        self.anchor_ids = []
        for i in (1, 2):
            cid = f"HUB1000-0{i}-piece-{i}"
            rec = {"id": cid, "domain": "adhoc", "source": "manual", "title": f"HUB1000 · {i}/2 · piece {i}",
                   "promptContext": {"rawText": f"piece {i}", "decomposedFrom": "adhoc-big-task-222"},
                   "status": "pending", "stacked": {"branch": "agent/insert-piece-proj-test", "seq": i, "total": 2}}
            write(self.q / "adhoc" / f"{cid}.json", rec)
            self.anchor_ids.append(cid)
        subs = [{"id": cid, "title": f"HUB1000 · {i+1}/2 · piece {i+1}", "status": "pending-merge", "phase": "built"} for i, cid in enumerate(self.anchor_ids)]
        self.hub = {"id": "adhoc-big-task-222", "title": "Big task", "hubLabel": "HUB1000", "source": "manual", "domain": "adhoc",
                    "subTasks": subs, "history": [], "premiumPriority": True}
        write(self.q / "coordinating" / "adhoc-big-task-222.json", self.hub)
        self.client = app.app.test_client()
        for p in (mock.patch.object(app, "queue_dir", return_value=self.q),
                  mock.patch.object(app, "get_active_repo_root", return_value="/repo")):
            p.start()
            self.addCleanup(p.stop)

    def post(self, body, hub="adhoc-big-task-222"):
        return self.client.post(f"/api/hub/{hub}/insert-piece", json=body)

    def hub_now(self):
        return json.loads((self.q / "coordinating" / "adhoc-big-task-222.json").read_text())

    def test_active_project_lands_piece_in_active_queue(self):
        """POST /api/hub/<id>/insert-piece without ?project= lands in the active project's queue and hub (HUB1112)."""
        r = self.post({"title": "Active piece", "rawText": "Do the active thing", "before": "HUB1000-01-piece-1"})
        self.assertEqual(r.status_code, 200, r.get_json())
        body = r.get_json()
        self.assertTrue(body["ok"])
        # The piece must land in the active hub's subTasks.
        active_hub_data = self.hub_now()
        active_ids = [s["id"] for s in active_hub_data["subTasks"]]
        self.assertIn(body["id"], active_ids)
        # The child record itself must live in the active queue.
        child_file = self.q / "adhoc" / f"{body['id']}.json"
        self.assertTrue(child_file.exists(), f"child not in active queue: {child_file}")

    def test_non_active_project_lands_piece_in_foreign_queue(self):
        """POST /api/hub/<id>/insert-piece with ?project= on a registered non-active project lands the piece in that project's queue and hub (HUB1112)."""
        import branch_projects
        # Second project: its own pipeline with its own coordinating hub.
        foreign_root = Path(tempfile.mkdtemp(prefix="insert-piece-foreign-"))
        foreign_pipeline = foreign_root / "pipeline"
        foreign_q = foreign_pipeline / "queue"
        foreign_q.mkdir(parents=True, exist_ok=True)
        foreign_hub_id = "foreign-hub-100"
        foreign_anchor_id = "HUB1001-01-dummy"
        foreign_anchor_rec = {"id": foreign_anchor_id, "domain": "adhoc", "source": "manual", "title": "HUB1001 · 1/1 · dummy",
                              "promptContext": {"rawText": "dummy", "decomposedFrom": foreign_hub_id},
                              "status": "pending", "stacked": {"branch": "agent/foreign-test", "seq": 1, "total": 1}}
        write(foreign_q / "adhoc" / f"{foreign_anchor_id}.json", foreign_anchor_rec)
        foreign_hub = {"id": foreign_hub_id, "title": "Foreign hub", "hubLabel": "HUB1001",
                       "source": "manual", "domain": "adhoc", "subTasks": [{"id": foreign_anchor_id, "title": "HUB1001 · 1/1 · dummy", "status": "pending-merge", "phase": "built"}],
                       "history": [], "premiumPriority": False}
        write(foreign_q / "coordinating" / f"{foreign_hub_id}.json", foreign_hub)
        foreign_repo_root = str(foreign_root)

        fake_scope = {
            "label": "foreign",
            "repoRoot": foreign_repo_root,
            "pipelineDir": str(foreign_pipeline),
            "repoPath": Path(foreign_repo_root),
            "qdir": foreign_q,
        }
        with mock.patch.object(branch_projects, "resolve_scope", return_value=fake_scope):
            r = self.client.post(
                f"/api/hub/{foreign_hub_id}/insert-piece",
                json={"title": "foreign piece", "rawText": "do the foreign thing", "before": foreign_anchor_id},
                query_string={"project": foreign_repo_root},
            )
        self.assertEqual(r.status_code, 200, r.get_json())
        body = r.get_json()
        self.assertTrue(body["ok"])
        # The piece must land in the FOREIGN hub's subTasks, not the active one.
        foreign_hub_data = json.loads((foreign_q / "coordinating" / f"{foreign_hub_id}.json").read_text())
        foreign_ids = [s["id"] for s in foreign_hub_data["subTasks"]]
        self.assertIn(body["id"], foreign_ids)
        active_hub_data = json.loads((self.q / "coordinating" / "adhoc-big-task-222.json").read_text())
        active_ids = [s["id"] for s in active_hub_data["subTasks"]]
        self.assertNotIn(body["id"], active_ids)
        # The child record itself must live in the foreign queue, not the active one.
        child_file = foreign_q / "adhoc" / f"{body['id']}.json"
        self.assertTrue(child_file.exists(), f"child not in foreign queue: {child_file}")

    def test_unregistered_project_returns_409_with_reason(self):
        """POST /api/hub/<id>/insert-piece with ?project= on an unregistered project returns 409 with a reason before touching the JS subprocess (HUB1112)."""
        import branch_projects
        with mock.patch.object(branch_projects, "resolve_scope", side_effect=LookupError("'bogus-project' is not a registered project")):
            r = self.client.post(
                "/api/hub/adhoc-big-task-222/insert-piece",
                json={"title": "t", "rawText": "r", "before": "HUB1000-01-piece-1"},
                query_string={"project": "bogus-project"},
            )
        self.assertEqual(r.status_code, 409)
        body = r.get_json()
        self.assertFalse(body["ok"])
        self.assertIn("reason", body)
        self.assertIn("bogus-project", body["reason"])
        # The hub must be untouched: no child record written, no subTask appended.
        active_hub_data = json.loads((self.q / "coordinating" / "adhoc-big-task-222.json").read_text())
        self.assertEqual(len(active_hub_data["subTasks"]), 2)


if __name__ == "__main__":
    unittest.main()
