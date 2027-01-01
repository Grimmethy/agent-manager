"""Tests for GET /api/token-efficiency (routes/token_efficiency.py). The runner is injected, so node and the real model-stats.db are never touched.

Run: .venv/bin/python -m unittest python.dashboard.test_token_efficiency_routes -v
"""
import json
import subprocess
import sys
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402
from routes import token_efficiency as route  # noqa: E402

GOOD = {"ok": True, "days": 3, "since": "T", "byLane": {"worker-3090": {"calls": 2}}, "byDay": {}, "note": "n"}


def fake_run(stdout="", returncode=0, stderr="", seen=None):
    def run(days):
        if seen is not None:
            seen.append(days)
        return subprocess.CompletedProcess(["node"], returncode, stdout, stderr)
    return run


def settle(days, limit=10):
    """Wait until the background refresh for days has finished (or give up after limit seconds)."""
    deadline = time.time() + limit
    while route.cache.in_flight(days) and time.time() < deadline:
        time.sleep(0.01)


class PureTest(unittest.TestCase):
    def test_days_is_a_whole_number_from_1_to_365_and_anything_else_is_7(self):
        self.assertEqual([route.parse_days(v) for v in (None, "", "x", "0", "-2", "3", " 14 ", "9999", "2.5")], [7, 7, 7, 7, 7, 3, 14, 365, 7])

    def test_the_report_is_the_last_json_object_the_command_printed_and_the_parsed_days_are_passed(self):
        seen = []
        self.assertEqual(route.read_report("3", run=fake_run("warning line\n" + json.dumps(GOOD) + "\n", seen=seen)), GOOD)
        route.read_report("junk", run=fake_run(json.dumps(GOOD), seen=seen))
        self.assertEqual(seen, [3, 7])

    def test_a_failure_of_the_command_is_an_error_object_never_an_exception(self):
        failed = {"ok": False, "error": "token-efficiency: unable to open database file"}
        self.assertEqual(route.read_report(7, run=fake_run(json.dumps(failed), 1)), failed)
        self.assertEqual(route.read_report(7, run=fake_run("", 1, "boom")), {"ok": False, "error": "boom"})
        self.assertEqual(route.read_report(7, run=fake_run("[1, 2]\n{\"x\": 1}\n"))["ok"], False)

        def missing(_days):
            raise FileNotFoundError("node")
        self.assertEqual(route.read_report(7, run=missing)["ok"], False)


class RouteTest(unittest.TestCase):
    def setUp(self):
        self.client = app.app.test_client()
        route.cache.reset_for_tests()

    def tearDown(self):
        settle(3)
        settle(7)
        route.cache.reset_for_tests()

    def test_get_answers_the_report_and_passes_the_days(self):
        seen = []
        with mock.patch.object(route, "_run_node", fake_run(json.dumps(GOOD), seen=seen)):
            first = self.client.get("/api/token-efficiency?days=3")
            settle(3)
            resp = self.client.get("/api/token-efficiency?days=3")
        self.assertEqual((first.status_code, first.get_json()), (202, {"ok": False, "computing": True}))
        self.assertEqual(seen[:1], [3])
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertEqual({k: body[k] for k in GOOD}, GOOD)
        for key in ("computedAt", "ageS", "stale", "refreshing"):
            self.assertIn(key, body)

    def test_get_answers_200_with_the_reason_when_the_report_cannot_be_made(self):
        with mock.patch.object(route, "_run_node", fake_run("", 1, "no database")):
            first = self.client.get("/api/token-efficiency")
            settle(7)
            resp = self.client.get("/api/token-efficiency")
        self.assertEqual((first.status_code, first.get_json()), (202, {"ok": False, "computing": True}))
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertEqual((body["ok"], body["error"]), (False, "no database"))

    def test_the_route_is_read_only(self):
        self.assertEqual(self.client.post("/api/token-efficiency", json={}).status_code, 405)


if __name__ == "__main__":
    unittest.main()
