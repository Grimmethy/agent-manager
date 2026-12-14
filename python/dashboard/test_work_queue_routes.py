import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import app  # noqa: E402
from routes import work_queue  # noqa: E402

_KEYS = ("AGENT_MANAGER_ORDER_FILE", "AGENT_MANAGER_PROJECTS_REGISTRY_PATH", "AGENT_MANAGER_FRICTION_LEDGER", "AGENT_MANAGER_FEATURES_DIR")


class WorkQueueRouteTests(unittest.TestCase):
    """The real route, the real node data module, temp files only."""

    def setUp(self):
        self.dir = Path(tempfile.mkdtemp(prefix="wq-route-"))
        self.saved = {k: os.environ.get(k) for k in _KEYS}
        self.saved_registry = app.PROJECT_REGISTRY_PATH
        os.environ.pop("AGENT_MANAGER_PROJECTS_REGISTRY_PATH", None)
        os.environ["AGENT_MANAGER_ORDER_FILE"] = str(self.dir / "order.json")
        os.environ["AGENT_MANAGER_FRICTION_LEDGER"] = str(self.dir / "ledger.jsonl")
        os.environ["AGENT_MANAGER_FEATURES_DIR"] = str(self.dir / "features")
        app.PROJECT_REGISTRY_PATH = self.dir / "projects.json"
        pipeline = self.dir / "p"
        app.PROJECT_REGISTRY_PATH.write_text(json.dumps([{"label": "p", "pipelineDir": str(pipeline)}]))
        (pipeline / "queue" / "pending").mkdir(parents=True)
        (pipeline / "queue" / "pending" / "t1.json").write_text(json.dumps({"id": "t1", "title": "Task one"}))
        self.client = app.app.test_client()

    def tearDown(self):
        for key, value in self.saved.items():
            os.environ.pop(key, None) if value is None else os.environ.__setitem__(key, value)
        app.PROJECT_REGISTRY_PATH = self.saved_registry
        shutil.rmtree(self.dir, ignore_errors=True)

    def order(self, n):
        rows = [{"id": "t%d" % i, "kind": "task", "parent": None, "number": i, "severity": "none", "reason": ""} for i in range(1, n + 1)]
        (self.dir / "order.json").write_text(json.dumps(rows))

    def test_a_page_and_the_counts(self):
        self.order(70)
        res = self.client.get("/api/work-queue")
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertEqual((len(body["rows"]), body["totalCount"], body["page"], body["pageSize"]), (50, 70, 1, 50))
        self.assertEqual(body["rows"][0]["title"], "Task one")  # the server's own project registry is used
        self.assertEqual(body["rows"][0]["status"], "pending")
        second = self.client.get("/api/work-queue?page=2").get_json()
        self.assertEqual([r["id"] for r in second["rows"]][:2], ["t51", "t52"])
        counts = self.client.get("/api/work-queue/counts").get_json()
        self.assertEqual(counts, {"ok": True, "counts": {"all": 70, "red": 0, "orange": 0, "yellow": 0, "muted": 0}})
        self.assertEqual(self.client.get("/api/work-queue/counts?kinds=feature").get_json()["counts"]["all"], 0)

    def test_missing_and_corrupted_order_file_are_500(self):
        for url in ("/api/work-queue", "/api/work-queue/counts"):
            res = self.client.get(url)
            self.assertEqual(res.status_code, 500)
            self.assertIn("order file is missing", res.get_json()["error"])
        (self.dir / "order.json").write_text("{")
        res = self.client.get("/api/work-queue")
        self.assertEqual(res.status_code, 500)
        self.assertIn("corrupted", res.get_json()["error"])

    def test_out_of_bounds_and_bad_arguments_are_400(self):
        self.order(3)
        for query in ("page=2", "page=0", "page=x", "pageSize=500", "kinds=cat", "severity=blue"):
            res = self.client.get("/api/work-queue?" + query)
            self.assertEqual(res.status_code, 400, query)
            self.assertFalse(res.get_json()["ok"])
            self.assertTrue(res.get_json()["error"])

    def test_a_node_that_cannot_answer_is_a_500(self):
        def boom(_text):
            raise OSError("no node")

        class Done:
            returncode = 1
            stdout = ""
            stderr = "SyntaxError: nope"

        self.assertEqual(work_queue.answer({}, run=boom)[1], 500)
        payload, code = work_queue.answer({}, run=lambda _t: Done())
        self.assertEqual(code, 500)
        self.assertIn("SyntaxError", payload["error"])


if __name__ == "__main__":
    unittest.main()
