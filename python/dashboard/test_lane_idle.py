import json
import os
import subprocess
import sys
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from flask import Flask  # noqa: E402
from routes import lane_idle as lane_mod  # noqa: E402

ROWS = [{"lane": "lane-a", "day": "2026-12-01", "busyHours": 1.5, "idleHours": 0.5}]


def _proc(returncode, stdout="", stderr=""):
    return subprocess.CompletedProcess(args=[], returncode=returncode, stdout=stdout, stderr=stderr)


class LaneIdleRoutesTest(unittest.TestCase):
    def setUp(self):
        app = Flask("lane-idle-test")
        app.register_blueprint(lane_mod.lane_idle_bp)
        app.config["TESTING"] = True
        self.client = app.test_client()

    def test_returns_200_with_rows(self):
        with mock.patch.object(lane_mod, "_run_cli", return_value=_proc(0, json.dumps(ROWS))):
            resp = self.client.get("/api/lanes/idle")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json(), ROWS)

    def test_returns_502_when_cli_fails(self):
        with mock.patch.object(lane_mod, "_run_cli", return_value=_proc(2, stderr="--days must be a positive integer\n")):
            resp = self.client.get("/api/lanes/idle?days=0")
        self.assertEqual(resp.status_code, 502)
        self.assertIn("positive integer", resp.get_json()["error"])

    def test_days_is_passed_through(self):
        with mock.patch.object(lane_mod, "_run_cli", return_value=_proc(0, json.dumps([]))) as run:
            resp = self.client.get("/api/lanes/idle?days=3")
        self.assertEqual(resp.status_code, 200)
        run.assert_called_once_with(["--days", "3"])

    def test_no_days_uses_cli_default(self):
        with mock.patch.object(lane_mod, "_run_cli", return_value=_proc(0, json.dumps([]))) as run:
            self.client.get("/api/lanes/idle")
        run.assert_called_once_with([])


if __name__ == "__main__":
    unittest.main()
