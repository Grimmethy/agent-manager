"""Hub Tasks rows under ?project=: each row carries the piece count, the progress roll-up and the priority, and the Sort choice applies
(GET /api/queue/coordinating?project=all&sort=priority|name). Temp directories and a stubbed registry only.

Run: .venv/bin/python -m unittest python.dashboard.test_hub_tasks_rows -v   (from the repo root)
"""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402


class HubTasksRowsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.alpha_q = self.tmp / "alpha" / "queue"
        self.beta_q = self.tmp / "beta" / "queue"
        entry = lambda name: {"repoRoot": str(self.tmp / name), "pipelineDir": str(self.tmp / name), "label": name}
        for p in (
            mock.patch.object(app, "queue_dir", return_value=self.alpha_q),
            mock.patch.object(app, "read_project_registry", return_value=[entry("alpha"), entry("beta")]),
            mock.patch.object(app, "_active_project_label", return_value="alpha"),
        ):
            p.start()
            self.addCleanup(p.stop)
        self.client = app.app.test_client()
        self.put(self.alpha_q, "z-old", title="Old unranked", createdAt="2026-01-01T00:00:00Z")
        self.put(self.alpha_q, "a-ranked", title="Zebra ranked", hubPriority=2, createdAt="2026-03-01T00:00:00Z",
                 subTasks=[{"id": "p1"}, {"id": "p2"}, {"id": "p3"}], progress={"done": 1, "total": 3})
        self.put(self.beta_q, "b-first", title="alpha first", hubPriority=1, createdAt="2026-02-01T00:00:00Z",
                 coordinatorBlocked={"escalated": True}, blockedReason="child stuck")
        self.put(self.beta_q, "b-new", title="Newer unranked", createdAt="2026-02-15T00:00:00Z")

    def put(self, queue, task_id, **extra):
        d = queue / "coordinating"
        d.mkdir(parents=True, exist_ok=True)
        (d / f"{task_id}.json").write_text(json.dumps({"id": task_id, **extra}))

    def ids(self, query):
        r = self.client.get("/api/queue/coordinating?" + query)
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        return r.get_json()

    def test_a_row_under_project_carries_count_progress_priority_and_stuck_reason(self):
        items = {i["id"]: i for i in self.ids("project=all")["items"]}
        self.assertEqual(items["a-ranked"]["subTaskCount"], 3)
        self.assertEqual(items["a-ranked"]["progress"], {"done": 1, "total": 3})
        self.assertEqual(items["a-ranked"]["hubPriority"], 2)
        self.assertEqual(items["b-first"]["hubPriority"], 1)
        self.assertEqual(items["b-first"]["coordinatorBlocked"], {"escalated": True})
        self.assertEqual(items["b-first"]["blockedReason"], "child stuck")
        self.assertNotIn("hubPriority", items["z-old"])

    def test_priority_sort_is_lowest_number_first_then_unranked_oldest_first_across_projects(self):
        self.assertEqual([i["id"] for i in self.ids("project=all")["items"]], ["b-first", "a-ranked", "z-old", "b-new"])
        self.assertEqual([i["id"] for i in self.ids("project=all&sort=priority")["items"]], ["b-first", "a-ranked", "z-old", "b-new"])

    def test_name_sort_is_by_title_ignoring_case_and_is_paged_after_sorting(self):
        self.assertEqual([i["id"] for i in self.ids("project=all&sort=name")["items"]], ["b-first", "b-new", "z-old", "a-ranked"])
        self.assertEqual([i["id"] for i in self.ids("project=all&sort=name&limit=2&offset=2")["items"]], ["z-old", "a-ranked"])

    def test_an_unreadable_record_sorts_last_and_is_still_reported(self):
        (self.beta_q / "coordinating" / "broken.json").write_text("{not json")
        body = self.ids("project=all&limit=10")
        self.assertEqual(body["unreadable"], [{"id": "broken", "project": "beta"}])
        self.assertEqual([i["id"] for i in body["items"]][0], "b-first")

    def test_other_states_ignore_sort(self):
        d = self.alpha_q / "pending"
        d.mkdir(parents=True)
        for n in ("p-b", "p-a"):
            (d / f"{n}.json").write_text(json.dumps({"id": n, "title": n}))
        r = self.client.get("/api/queue/pending?project=active&sort=name")
        self.assertEqual(sorted(i["id"] for i in r.get_json()["items"]), ["p-a", "p-b"])


if __name__ == "__main__":
    unittest.main()
