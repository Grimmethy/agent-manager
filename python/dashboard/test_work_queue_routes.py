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

_KEYS = ("AGENT_MANAGER_WORK_QUEUE_INDEX", "AGENT_MANAGER_ORDER_FILE", "AGENT_MANAGER_PROJECTS_REGISTRY_PATH", "AGENT_MANAGER_FRICTION_LEDGER", "AGENT_MANAGER_FEATURES_DIR", "AGENT_MANAGER_WORK_QUEUE_PINS")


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
        os.environ["AGENT_MANAGER_WORK_QUEUE_INDEX"] = str(self.dir / "index.json")
        os.environ["AGENT_MANAGER_WORK_QUEUE_PINS"] = str(self.dir / "pins.json")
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
        self.assertEqual((counts["ok"], counts["counts"]), (True, {"all": 70, "red": 0, "orange": 0, "yellow": 0, "muted": 0}))
        self.assertEqual((counts["filterCounts"]["pending"], counts["filterCounts"]["blocked"]), (1, 0))
        self.assertEqual(self.client.get("/api/work-queue/counts?kinds=feature").get_json()["counts"]["all"], 0)

    def test_a_filter_a_search_and_a_project(self):
        self.order(3)
        other = self.dir / "q"
        (other / "queue" / "blocked").mkdir(parents=True)
        (other / "queue" / "blocked" / "stuck.json").write_text(json.dumps({"id": "stuck", "title": "A stuck one"}))
        app.PROJECT_REGISTRY_PATH.write_text(json.dumps([{"label": "p", "pipelineDir": str(self.dir / "p")}, {"label": "q", "pipelineDir": str(other)}]))
        rows = lambda query: [r["id"] for r in self.client.get("/api/work-queue?" + query).get_json()["rows"]]
        self.assertEqual(rows("filter=blocked"), ["stuck"])
        self.assertEqual(rows("filter=pending"), ["t1"])
        self.assertEqual(rows("q=stuck"), ["stuck"])
        self.assertEqual(rows("project=q"), ["stuck"])
        saved = app.queue_dir
        app.queue_dir = lambda: other / "queue"
        try:
            self.assertEqual(rows("project=active"), ["stuck"])
            self.assertEqual(self.client.get("/api/work-queue/counts?project=active").get_json()["filterCounts"]["all"], 1)
        finally:
            app.queue_dir = saved

    def test_a_pin_is_saved_shown_on_the_row_and_removed(self):
        self.order(3)
        res = self.client.post("/api/work-queue/pin", json={"id": "t3", "number": 1, "note": "now"})
        self.assertEqual((res.status_code, res.get_json()["ok"]), (200, True))
        row = self.client.get("/api/work-queue").get_json()["rows"][0]
        self.assertEqual((row["id"], row["number"], row["pinned"], row["pinNote"]), ("t3", "1", 1, "now"))
        self.assertEqual(self.client.post("/api/work-queue/pin", json={"id": "t3", "number": 0}).status_code, 400)
        self.assertEqual(self.client.post("/api/work-queue/pin", json={"id": "t3"}).status_code, 400)
        self.assertEqual(self.client.post("/api/work-queue/pin", json={"id": "t3", "number": None}).get_json()["pins"], [])
        self.assertEqual(self.client.get("/api/work-queue").get_json()["rows"][0]["id"], "t1")

    def test_the_triage_list_of_a_group(self):
        self.order(1)
        body = self.client.get("/api/work-queue?filter=triage").get_json()
        group = body["triage"]["groups"][0]["key"]
        self.assertEqual([r["id"] for r in body["rows"]], ["t1"])
        tasks = self.client.get("/api/work-queue/triage", query_string={"group": group}).get_json()
        self.assertEqual((tasks["ok"], [t["id"] for t in tasks["tasks"]]), (True, ["t1"]))
        self.assertEqual(self.client.get("/api/work-queue/triage?group=no|such").get_json()["tasks"], [])

    def test_a_folded_item_goes_to_feature_forge(self):
        sent = []

        class Answer:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def read(self):
                return b'{"id": "FF-9"}'

        def opener(req, timeout):
            sent.append((req.full_url, json.loads(req.data)))
            return Answer()

        payload, code = work_queue.feature_item("my-entry", "A title", "Body", url="http://forge/api/features/my-entry/checklist/items", opener=opener)
        self.assertEqual((code, payload), (200, {"ok": True, "id": "FF-9"}))
        self.assertEqual(sent, [("http://forge/api/features/my-entry/checklist/items", {"title": "A title", "body": "Body"})])
        for bad in (("../up", "t", "b"), ("e", " ", "b"), ("e", "t", None), (None, "t", "b")):
            self.assertEqual(work_queue.feature_item(*bad, url="http://forge/x", opener=opener)[1], 400)
        self.assertEqual(len(sent), 1)
        self.assertEqual(self.client.post("/api/work-queue/feature-item", json={}).status_code, 400)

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


class FeatureOrderRouteTests(unittest.TestCase):
    """Feature Forge stands in as a real HTTP server on this machine that keeps one order in memory."""

    def setUp(self):
        import threading
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

        state = self.state = {"order": ["a", "b", "c"], "refuse": False}

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _send(self, code, payload):
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps(payload).encode())

            def do_GET(self):
                self._send(200, {"order": state["order"], "ranks": {}}) if self.path == "/api/features/order" else self._send(404, {})

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                if state["refuse"]:
                    return self._send(400, {"error": "no such feature: z"})
                state["order"] = body["order"]
                self._send(200, {"order": state["order"]})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.saved_manifest = app.PLUGINS_MANIFEST_PATH
        self.dir = Path(tempfile.mkdtemp(prefix="wq-forge-"))
        app.PLUGINS_MANIFEST_PATH = self.dir / "plugins.json"
        self.manifest("http://127.0.0.1:%d/" % self.server.server_address[1])
        self.client = app.app.test_client()

    def manifest(self, url):
        app.PLUGINS_MANIFEST_PATH.write_text(json.dumps([{"name": "featureforge", "url": url}] if url else []))

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        app.PLUGINS_MANIFEST_PATH = self.saved_manifest
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_reads_and_saves_feature_forges_order(self):
        self.assertEqual(self.client.get("/api/work-queue/feature-order").get_json(), {"ok": True, "order": ["a", "b", "c"]})
        res = self.client.post("/api/work-queue/feature-order", json={"order": ["c", "a", "b"]})
        self.assertEqual((res.status_code, res.get_json()["order"]), (200, ["c", "a", "b"]))
        self.assertEqual(self.state["order"], ["c", "a", "b"])

    def test_a_bad_order_is_400_and_a_refusal_keeps_its_message(self):
        for body in ({}, {"order": "a"}, {"order": [1]}, {"order": [""]}):
            self.assertEqual(self.client.post("/api/work-queue/feature-order", json=body).status_code, 400, body)
        self.assertEqual(self.state["order"], ["a", "b", "c"])
        self.state["refuse"] = True
        res = self.client.post("/api/work-queue/feature-order", json={"order": ["z"]})
        self.assertEqual(res.status_code, 400)
        self.assertIn("no such feature: z", res.get_json()["error"])

    def test_an_answer_without_an_order_is_502(self):
        for odd in (None, "a,b", {"a": 1}):
            self.state["order"] = odd
            res = self.client.get("/api/work-queue/feature-order")
            self.assertEqual(res.status_code, 502, odd)
            self.assertIn("without an order", res.get_json()["error"])

    def test_a_feature_forge_that_is_not_there_is_502(self):
        self.manifest("http://127.0.0.1:1/")
        res = self.client.get("/api/work-queue/feature-order")
        self.assertEqual(res.status_code, 502)
        self.assertIn("cannot be reached", res.get_json()["error"])
        self.manifest(None)
        res = self.client.get("/api/work-queue/feature-order")
        self.assertEqual(res.status_code, 502)
        self.assertIn("not in the plugin list", res.get_json()["error"])

if __name__ == "__main__":
    unittest.main()
