"""Tests for GET /api/token-efficiency answered from the background cache (routes/token_efficiency.py).

The runner is a fake that blocks on an Event, so node never runs. The queue and the stats database are in a temp folder
(AGENT_MANAGER_PIPELINE_DIR / AGENT_MANAGER_MODEL_STATS_DB_PATH), so the real queue is never read.

Run from the repo root: python3 -m unittest discover -s python/tests -p test_token_efficiency_route.py -v
"""
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

DASHBOARD = Path(__file__).resolve().parents[1] / "dashboard"
sys.path.insert(0, str(DASHBOARD))

from flask import Flask  # noqa: E402
from routes import token_efficiency as route  # noqa: E402

GOOD = {"ok": True, "days": 7, "since": "T", "byLane": {}, "byDay": {}, "note": "n"}
cache = route.cache
URL = "/api/token-efficiency?days=7"


def settle(days=7, limit=10):
    """Wait until the background refresh for days has finished (or give up after limit seconds)."""
    deadline = time.time() + limit
    while cache.in_flight(days) and time.time() < deadline:
        time.sleep(0.01)


class FakeRunner:
    """Counts calls and blocks each one until release is set."""

    def __init__(self):
        self.calls = 0
        self.entered = threading.Event()
        self.release = threading.Event()
        self._lock = threading.Lock()

    def __call__(self, days):
        with self._lock:
            self.calls += 1
        self.entered.set()
        self.release.wait(10)
        return subprocess.CompletedProcess(["node"], 0, json.dumps(GOOD), "")

    def count(self):
        with self._lock:
            return self.calls


class TokenEfficiencyRouteTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        root = Path(self._tmp.name)
        self.queue = root / "queue"
        (self.queue / "drafting").mkdir(parents=True)
        self._env = mock.patch.dict(os.environ, {
            "AGENT_MANAGER_PIPELINE_DIR": str(root),
            "AGENT_MANAGER_MODEL_STATS_DB_PATH": str(root / "model-stats.db"),
        })
        self._env.start()
        self.runner = FakeRunner()
        self._patch = mock.patch.object(route, "_run_node", self.runner)
        self._patch.start()
        cache.reset_for_tests()
        flask_app = Flask(__name__)
        flask_app.register_blueprint(route.token_efficiency_bp)
        self.client = flask_app.test_client()

    def tearDown(self):
        self.runner.release.set()
        settle(7)
        self._patch.stop()
        self._env.stop()
        cache.reset_for_tests()
        self._tmp.cleanup()

    def seed_stale_report(self):
        with cache._lock:
            cache._REPORTS[7] = {"report": GOOD, "signature": ("an older queue",), "computedAt": time.time() - 120}

    def test_no_report_returns_202_computing_immediately(self):
        t0 = time.time()
        resp = self.client.get(URL)
        elapsed = time.time() - t0
        self.assertEqual(resp.status_code, 202)
        self.assertEqual(resp.get_json(), {"ok": False, "computing": True})
        self.assertLess(elapsed, 1)
        self.assertTrue(self.runner.entered.wait(5))
        self.assertFalse(self.runner.release.is_set())

    def test_stale_report_answers_fast_with_one_runner_call(self):
        self.seed_stale_report()
        codes, durations, body = [], [], None
        for _ in range(5):
            t0 = time.time()
            resp = self.client.get(URL)
            durations.append(time.time() - t0)
            codes.append(resp.status_code)
            body = resp.get_json()
        self.assertEqual(codes, [200] * 5)
        self.assertTrue(all(d < 1 for d in durations), durations)
        self.assertTrue(self.runner.entered.wait(5))
        self.assertEqual(self.runner.count(), 1)
        self.assertTrue(body["stale"])
        self.assertTrue(body["refreshing"])

    def test_after_release_next_request_is_200_not_stale(self):
        self.assertEqual(self.client.get(URL).status_code, 202)
        self.assertTrue(self.runner.entered.wait(5))
        self.runner.release.set()
        settle(7)
        resp = self.client.get(URL)
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertFalse(body["stale"])
        self.assertFalse(body["refreshing"])
        for key in ("computedAt", "ageS"):
            self.assertIn(key, body)
        self.assertEqual({k: body[k] for k in GOOD}, GOOD)
        self.assertEqual(self.runner.count(), 1)

    def test_changed_queue_file_starts_exactly_one_refresh(self):
        self.runner.release.set()
        self.assertEqual(self.client.get(URL).status_code, 202)
        settle(7)
        self.assertEqual(self.runner.count(), 1)
        self.assertFalse(self.client.get(URL).get_json()["stale"])
        (self.queue / "drafting" / "T-1.json").write_text("{}")
        resp = self.client.get(URL)
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(resp.get_json()["stale"])
        settle(7)
        self.assertEqual(self.runner.count(), 2)
        self.assertFalse(self.client.get(URL).get_json()["stale"])
        self.assertEqual(self.runner.count(), 2)


if __name__ == "__main__":
    unittest.main()
