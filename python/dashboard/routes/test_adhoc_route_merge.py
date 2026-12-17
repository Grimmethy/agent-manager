"""Route tests for the all-project adhoc endpoint (/api/adhoc-tasks).

Run: python -m unittest python.dashboard.routes.test_adhoc_route_merge -v
The live queue is never read: AGENT_MANAGER_QUEUE_CACHE_DIR points at a temp dir and the
project registry accessor is patched to two temp projects, A and B.
"""
import json
import os
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent.parent))

import app  # noqa: E402
import routes.shared_misc as shared_misc  # noqa: E402


def _write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data), encoding="utf-8")


class AdhocRouteMergeTest(unittest.TestCase):
    def setUp(self):
        self._tmp = TemporaryDirectory()
        root = Path(self._tmp.name)
        self.queues = {}
        self.registry = []
        for label in ("A", "B"):
            pipeline = root / label
            self.queues[label] = pipeline / "queue"
            self.queues[label].mkdir(parents=True)
            self.registry.append({
                "label": label,
                "repoRoot": str(root / f"{label}-repo"),
                "pipelineDir": str(pipeline),
                "domainsPath": str(pipeline / "task-domains.json"),
            })
        self._env = mock.patch.dict(os.environ, {"AGENT_MANAGER_QUEUE_CACHE_DIR": str(root / "cache")})
        self._env.start()
        self._reg = mock.patch.object(app, "read_project_registry", side_effect=lambda: list(self.registry))
        self._reg.start()
        shared_misc._adhoc_state.clear()
        self.client = app.app.test_client()

    def tearDown(self):
        self._reg.stop()
        self._env.stop()
        shared_misc._adhoc_state.clear()
        self._tmp.cleanup()

    def _adhoc(self, label, task_id):
        _write(self.queues[label] / "adhoc" / f"{task_id}.json", {
            "id": task_id, "title": f"{task_id} title", "createdAt": "2026-01-01T00:00:00Z", "domain": "adhoc",
        })

    def _get(self, query):
        resp = self.client.get(f"/api/adhoc-tasks?project={query}")
        return resp.status_code, resp.get_json()

    def test_all_returns_both_projects(self):
        self._adhoc("A", "adhoc-a1")
        self._adhoc("B", "adhoc-b1")
        status, body = self._get("all")
        self.assertEqual(status, 200)
        self.assertEqual(sorted(t["id"] for t in body["tasks"]), ["adhoc-a1", "adhoc-b1"])
        for key in ("tasks", "filteredOut", "skipped", "projectErrors"):
            self.assertIn(key, body)

    def test_project_filter_lists_other_project_as_filtered_out(self):
        self._adhoc("A", "adhoc-a1")
        self._adhoc("B", "adhoc-b1")
        status, body = self._get("A")
        self.assertEqual(status, 200)
        self.assertEqual([t["id"] for t in body["tasks"]], ["adhoc-a1"])
        self.assertEqual(body["filteredOut"], [{"project": "B", "id": "adhoc-b1"}])

    def test_unknown_project_is_400_naming_known_projects(self):
        status, body = self._get("nope")
        self.assertEqual(status, 400)
        self.assertIn("A", body["error"])
        self.assertIn("B", body["error"])

    def test_empty_project_does_not_hide_other_project(self):
        self._adhoc("B", "adhoc-b1")
        status, body = self._get("all")
        self.assertEqual([t["id"] for t in body["tasks"]], ["adhoc-b1"])

    def test_record_without_project_field_is_tagged_with_its_queue(self):
        self._adhoc("B", "adhoc-b1")
        _, body = self._get("all")
        self.assertEqual(body["tasks"][0]["project"], "B")

    def test_one_project_error_does_not_stop_others(self):
        self._adhoc("B", "adhoc-b1")
        real = shared_misc._compute_adhoc_tasks

        def flaky(qdir, include_done):
            if qdir == self.queues["A"]:
                raise RuntimeError("boom")
            return real(qdir, include_done)

        with mock.patch.object(shared_misc, "_compute_adhoc_tasks", side_effect=flaky):
            status, body = self._get("all")
        self.assertEqual(status, 200)
        self.assertEqual(body["projectErrors"], [{"project": "A", "error": "boom"}])
        self.assertEqual([t["id"] for t in body["tasks"]], ["adhoc-b1"])

    def test_record_missing_title_is_skipped(self):
        _write(self.queues["A"] / "drafting" / "worker1" / "adhoc-bad.json", {
            "id": "adhoc-bad", "createdAt": "2026-01-01T00:00:00Z", "domain": "adhoc",
        })
        status, body = self._get("all")
        self.assertEqual(status, 200)
        self.assertEqual(body["tasks"], [])
        self.assertEqual(len(body["skipped"]), 1)
        self.assertEqual(body["skipped"][0]["project"], "A")
        self.assertTrue(body["skipped"][0]["file"].endswith("adhoc-bad.json"))

    def test_same_id_in_two_projects_is_kept_twice(self):
        self._adhoc("A", "adhoc-same")
        self._adhoc("B", "adhoc-same")
        _, body = self._get("all")
        self.assertEqual(sorted(t["project"] for t in body["tasks"]), ["A", "B"])
        self.assertEqual([t["id"] for t in body["tasks"]], ["adhoc-same", "adhoc-same"])


if __name__ == "__main__":
    unittest.main()
