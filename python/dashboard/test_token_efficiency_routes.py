"""Tests for GET /api/token-efficiency (routes/token_efficiency.py). The runner is injected, so node and the real model-stats.db are never touched.

Run: .venv/bin/python -m unittest python.dashboard.test_token_efficiency_routes -v
"""
import json
import subprocess
import sys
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

    def test_get_answers_the_report_and_passes_the_days(self):
        seen = []
        with mock.patch.object(route, "_run_node", fake_run(json.dumps(GOOD), seen=seen)):
            resp = self.client.get("/api/token-efficiency?days=3")
        self.assertEqual((resp.status_code, resp.get_json()), (200, GOOD))
        self.assertEqual(seen, [3])

    def test_get_answers_200_with_the_reason_when_the_report_cannot_be_made(self):
        with mock.patch.object(route, "_run_node", fake_run("", 1, "no database")):
            resp = self.client.get("/api/token-efficiency")
        self.assertEqual((resp.status_code, resp.get_json()), (200, {"ok": False, "error": "no database"}))

    def test_the_route_is_read_only(self):
        self.assertEqual(self.client.post("/api/token-efficiency", json={}).status_code, 405)


if __name__ == "__main__":
    unittest.main()
