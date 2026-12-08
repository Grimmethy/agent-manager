import json
import os
import subprocess
import sys
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from flask import Flask  # noqa: E402
from routes import stranded_sources as mod  # noqa: E402

ROWS = [{"kind": "stalled", "source": "brain_dump_sort", "count": 3, "oldestAgeH": 30.0, "lastAttemptAgeH": 26.0, "watched": True, "projects": ["a"], "lanes": ["worker-3090"]}]


def _proc(returncode, stdout="", stderr=""):
    return subprocess.CompletedProcess(args=[], returncode=returncode, stdout=stdout, stderr=stderr)


class StrandedSourcesRouteTest(unittest.TestCase):
    def setUp(self):
        mod._cache.update({"at": 0.0, "rows": None})
        app = Flask("stranded-sources-test")
        app.register_blueprint(mod.stranded_sources_bp)
        app.config["TESTING"] = True
        self.client = app.test_client()

    def test_returns_the_cli_rows(self):
        with mock.patch.object(mod, "_run_cli", return_value=_proc(0, json.dumps(ROWS))):
            resp = self.client.get("/api/lanes/stranded-sources")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json()["rows"], ROWS)

    def test_a_second_request_within_the_cache_window_does_not_run_the_cli_again(self):
        with mock.patch.object(mod, "_run_cli", return_value=_proc(0, json.dumps(ROWS))) as run:
            self.client.get("/api/lanes/stranded-sources")
            self.client.get("/api/lanes/stranded-sources")
        self.assertEqual(run.call_count, 1)

    def test_returns_502_and_caches_nothing_when_the_cli_fails(self):
        with mock.patch.object(mod, "_run_cli", return_value=_proc(1, stderr="boom\n")):
            resp = self.client.get("/api/lanes/stranded-sources")
        self.assertEqual(resp.status_code, 502)
        self.assertIn("boom", resp.get_json()["error"])
        self.assertIsNone(mod._cache["rows"])

    def test_bad_json_is_a_502(self):
        with mock.patch.object(mod, "_run_cli", return_value=_proc(0, "not json")):
            resp = self.client.get("/api/lanes/stranded-sources")
        self.assertEqual(resp.status_code, 502)


if __name__ == "__main__":
    unittest.main()
