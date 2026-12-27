"""GET /api/task-anywhere/<id> finds a task in any registered project's queue and names the project.

Run: .venv/bin/python -m unittest python.dashboard.tests.test_task_anywhere_get_cross_project -v
"""
import json
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

DASHBOARD_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(DASHBOARD_DIR))

import app  # noqa: E402
import branch_projects  # noqa: E402


class TaskAnywhereGetCrossProjectTest(unittest.TestCase):
    def setUp(self):
        self._tmp = TemporaryDirectory()
        root = Path(self._tmp.name)
        self.active_root = root / "primary"
        self.active_queue = self.active_root / "queue"
        (self.active_queue / "pending").mkdir(parents=True)
        self.other_repo = root / "other"
        self.other_pipeline = root / "other-pipeline"
        (self.other_pipeline / "queue" / "pending").mkdir(parents=True)
        (self.other_repo / ".git").mkdir(parents=True)
        (self.active_root / ".git").mkdir(parents=True)
        self.registry = [
            {"label": "primary", "repoRoot": str(self.active_root), "pipelineDir": str(self.active_root), "active": True},
            {"label": "other", "repoRoot": str(self.other_repo), "pipelineDir": str(self.other_pipeline), "active": False},
        ]
        self._patches = [
            mock.patch.object(app, "queue_dir", return_value=self.active_queue),
            mock.patch.object(app, "get_active_repo_root", return_value=str(self.active_root)),
            mock.patch.object(branch_projects, "registered_projects", return_value=self.registry),
        ]
        for p in self._patches:
            p.start()
        self.client = app.app.test_client()

    def tearDown(self):
        for p in self._patches:
            p.stop()
        self._tmp.cleanup()

    def _write(self, queue, task_id, title):
        (queue / "pending" / f"{task_id}.json").write_text(json.dumps({"id": task_id, "title": title, "history": []}), encoding="utf-8")

    def test_task_of_another_project_is_found_and_the_project_is_named(self):
        self._write(self.other_pipeline / "queue", "far-1", "far task")
        res = self.client.get("/api/task-anywhere/far-1")
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertEqual(body["title"], "far task")
        self.assertEqual(body["_foundState"], "pending")
        self.assertEqual(body["_project"]["label"], "other")
        self.assertEqual(body["_project"]["repoRoot"], str(self.other_repo.resolve()))

    def test_project_param_looks_in_that_project(self):
        self._write(self.other_pipeline / "queue", "far-2", "far task")
        res = self.client.get("/api/task-anywhere/far-2?project=" + str(self.other_repo))
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.get_json()["_project"]["label"], "other")

    def test_active_project_task_is_named_with_the_active_project(self):
        self._write(self.active_queue, "near-1", "near task")
        res = self.client.get("/api/task-anywhere/near-1")
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.get_json()["_project"]["label"], "primary")

    def test_project_param_does_not_fall_back_to_other_projects(self):
        self._write(self.other_pipeline / "queue", "far-3", "far task")
        res = self.client.get("/api/task-anywhere/far-3?project=" + str(self.active_root))
        self.assertEqual(res.status_code, 404)

    def test_unknown_project_is_404_with_reason(self):
        res = self.client.get("/api/task-anywhere/far-3?project=/nowhere/at/all")
        self.assertEqual(res.status_code, 404)
        self.assertIn("not a registered project", res.get_data(as_text=True))

    def test_unknown_id_is_404_with_a_plain_reason_naming_the_queues_searched(self):
        res = self.client.get("/api/task-anywhere/no-such-task")
        self.assertEqual(res.status_code, 404)
        text = res.get_data(as_text=True)
        self.assertIn("no-such-task not found in any queue state", text)
        self.assertIn(str(self.other_pipeline / "queue"), text)


if __name__ == "__main__":
    unittest.main()
