"""Hub Tasks finds a hub of any registered project: GET /api/queue/coordinating?project=all&q= (hub label / record id / title, before paging),
with each row's project and label, each project listed once, and unreadable records reported. Temp directories and a stubbed registry only.

Run: .venv/bin/python -m unittest python.dashboard.test_hub_tasks_search -v   (from the repo root)
"""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402


class HubTasksSearchTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.alpha_q = self.tmp / "alpha" / "queue"
        self.beta_q = self.tmp / "beta" / "queue"
        entry = lambda name: {"repoRoot": str(self.tmp / name), "pipelineDir": str(self.tmp / name), "label": name}
        # beta is registered twice, as the live registry has agent-manager twice.
        registry = [entry("alpha"), entry("beta"), entry("beta")]
        for p in (
            mock.patch.object(app, "queue_dir", return_value=self.alpha_q),
            mock.patch.object(app, "read_project_registry", return_value=registry),
            mock.patch.object(app, "_active_project_label", return_value="alpha"),
        ):
            p.start()
            self.addCleanup(p.stop)
        self.client = app.app.test_client()
        for i in range(12):
            self.put(self.alpha_q, f"a-{i:02d}", hubLabel=f"HUB01{i:02d}", title=f"Alpha work {i}")
        self.put(self.beta_q, "zz-record", hubLabel="HUB0028", title="Superseded Sale Plan", subTasks=[{"id": "c1"}, {"id": "c2"}])

    def put(self, queue, task_id, **extra):
        d = queue / "coordinating"
        d.mkdir(parents=True, exist_ok=True)
        (d / f"{task_id}.json").write_text(json.dumps({"id": task_id, **extra}))

    def get(self, query):
        r = self.client.get("/api/queue/coordinating?" + query)
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        return r.get_json()

    def test_all_projects_lists_a_second_projects_hub_once_with_its_label_and_piece_count(self):
        body = self.get("project=all")
        self.assertEqual(body["total"], 13)
        beta = [i for i in body["items"] if i["project"] == "beta"]
        self.assertEqual([(i["id"], i["hubLabel"], i["subTaskCount"]) for i in beta], [("zz-record", "HUB0028", 2)])
        self.assertEqual(body["projects"], ["alpha", "beta"])
        self.assertEqual(body["unreadable"], [])

    def test_search_matches_label_record_id_or_title_beyond_the_first_page(self):
        for q in ("hub0028", "ZZ-REC", "sale plan"):
            body = self.get(f"project=all&limit=10&offset=0&q={q}")
            self.assertEqual([i["id"] for i in body["items"]], ["zz-record"], q)
            self.assertEqual(body["total"], 1, q)

    def test_search_is_paged_after_it_filters(self):
        body = self.get("project=all&q=alpha&limit=5&offset=10")
        self.assertEqual(body["total"], 12)
        self.assertEqual([i["id"] for i in body["items"]], ["a-10", "a-11"])

    def test_a_named_project_and_an_empty_match(self):
        self.assertEqual(self.get("project=beta")["total"], 1)
        self.assertEqual(self.get("project=beta&q=alpha")["items"], [])
        self.assertEqual(self.get("project=active")["total"], 12)

    def test_an_unreadable_record_is_reported_with_and_without_a_search(self):
        (self.beta_q / "coordinating" / "broken.json").write_text("{not json")
        for query in ("project=beta", "project=beta&q=nothing-matches-this"):
            self.assertEqual(self.get(query)["unreadable"], [{"id": "broken", "project": "beta"}], query)

    def test_the_search_and_the_hub_fields_belong_to_hubs_only(self):
        d = self.beta_q / "pending"
        d.mkdir(parents=True)
        (d / "p1.json").write_text(json.dumps({"id": "p1", "title": "x"}))
        r = self.client.get("/api/queue/pending?project=all&q=nothing")
        body = r.get_json()
        self.assertEqual([i["id"] for i in body["items"]], ["p1"])
        self.assertEqual(sorted(body), ["items", "total"])
        self.assertNotIn("hubLabel", body["items"][0])


if __name__ == "__main__":
    unittest.main()
