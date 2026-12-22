import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from flask import Flask  # noqa: E402

from routes import concerns  # noqa: E402

QUEUE = '[{"id": "q1", "position": 1}, {"id": "q2", "position": 2}]'


def done(stdout="[]", stderr="", code=0):
    return subprocess.CompletedProcess(args=["node"], returncode=code, stdout=stdout, stderr=stderr)


class ResponseQueueRouteTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.saved = dict(os.environ)
        os.environ["HOME"] = self.tmp.name
        os.environ["AGENT_MANAGER_CONCERNS_DIR"] = self.tmp.name
        os.environ["AGENT_MANAGER_DISPATCH_ENQUEUE"] = "off"
        os.environ["AGENT_MANAGER_CHAT_PLUGIN_URL"] = ""
        os.environ["AGENT_MANAGER_DISPATCH_QUEUE"] = str(Path(self.tmp.name) / "dispatch.json")
        app = Flask(__name__, template_folder=str(Path(__file__).resolve().parents[1] / "templates"))
        app.register_blueprint(concerns.concerns_bp)
        self.client = app.test_client()

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self.saved)
        self.tmp.cleanup()

    def test_success_returns_the_order_from_the_cli(self):
        with mock.patch.object(concerns.subprocess, "run", return_value=done(QUEUE)) as run:
            got = self.client.get("/api/response-queue")
        self.assertEqual(got.status_code, 200)
        self.assertEqual(got.get_json(), {"queue": [{"id": "q1", "position": 1}, {"id": "q2", "position": 2}]})
        self.assertEqual(run.call_args.args[0][1], str(concerns._RESPONSE_QUEUE_CLI))

    def test_a_node_failure_is_a_502_with_the_reason(self):
        failed = done("", "response queue: the question store is unreadable\n", 1)
        with mock.patch.object(concerns.subprocess, "run", return_value=failed):
            got = self.client.get("/api/response-queue")
        self.assertEqual(got.status_code, 502)
        self.assertEqual(got.get_json(), {"error": "response queue: the question store is unreadable"})

    def test_a_timeout_is_a_502(self):
        slow = subprocess.TimeoutExpired(cmd="node", timeout=1)
        with mock.patch.object(concerns.subprocess, "run", side_effect=slow):
            got = self.client.get("/api/response-queue")
        self.assertEqual(got.status_code, 502)
        self.assertEqual(got.get_json(), {"error": "the response queue command did not finish"})

    def test_non_json_output_is_a_502(self):
        with mock.patch.object(concerns.subprocess, "run", return_value=done("not json")):
            got = self.client.get("/api/response-queue")
        self.assertEqual(got.status_code, 502)
        self.assertEqual(got.get_json(), {"error": "response queue output was not JSON"})

    def test_a_post_is_refused(self):
        got = self.client.post("/api/response-queue", json={})
        self.assertEqual(got.status_code, 405)

    def test_a_success_after_a_failure_is_a_200(self):
        slow = subprocess.TimeoutExpired(cmd="node", timeout=1)
        with mock.patch.object(concerns.subprocess, "run", side_effect=[slow, done(QUEUE)]):
            first = self.client.get("/api/response-queue")
            second = self.client.get("/api/response-queue")
        self.assertEqual(first.status_code, 502)
        self.assertEqual(second.status_code, 200)
        self.assertEqual(len(second.get_json()["queue"]), 2)


if __name__ == "__main__":
    unittest.main()
