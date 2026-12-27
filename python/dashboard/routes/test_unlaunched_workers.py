"""Tests for GET /api/workers/unlaunched (routes/unlaunched_workers.py).

Run: cd python/dashboard && python3 -m unittest routes.test_unlaunched_workers -v

subprocess.run is patched in the route module, so no real node process is started.
"""
import json
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent.parent))

from flask import Flask  # noqa: E402

from routes import unlaunched_workers  # noqa: E402


def _make_client():
    app = Flask(__name__)
    app.config["TESTING"] = True
    app.register_blueprint(unlaunched_workers.unlaunched_workers_bp)
    return app.test_client()


class TestUnlaunchedWorkersRoute(unittest.TestCase):
    def setUp(self):
        self.client = _make_client()

    def test_success_returns_cli_payload_unchanged(self):
        payload = {"items": [{"plugin": "p", "script": "x-trigger.js", "state": "unlaunched", "since": None}]}
        stub = SimpleNamespace(returncode=0, stdout=json.dumps(payload) + "\n", stderr="")
        with patch("routes.unlaunched_workers.subprocess.run", return_value=stub) as run:
            res = self.client.get("/api/workers/unlaunched")
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.get_json(), payload)
        args = run.call_args[0][0]
        self.assertEqual(args[0], "node")
        self.assertTrue(args[1].endswith("unlaunched-workers.js"))
        self.assertEqual(args[2], "--json")

    def test_nonzero_exit_answers_200_with_error(self):
        stub = SimpleNamespace(returncode=1, stdout="", stderr="boom")
        with patch("routes.unlaunched_workers.subprocess.run", return_value=stub):
            res = self.client.get("/api/workers/unlaunched")
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertIn("error", body)
        self.assertIn("boom", body["error"])

    def test_unparseable_output_answers_200_with_error(self):
        stub = SimpleNamespace(returncode=0, stdout="not json", stderr="")
        with patch("routes.unlaunched_workers.subprocess.run", return_value=stub):
            res = self.client.get("/api/workers/unlaunched")
        self.assertEqual(res.status_code, 200)
        self.assertIn("error", res.get_json())


if __name__ == "__main__":
    unittest.main()
