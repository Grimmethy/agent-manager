import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))
import app  # noqa: E402


class AtomizerRoute(unittest.TestCase):
    def _get(self, url, **run_kwargs):
        with mock.patch("routes.capability.subprocess.run", **run_kwargs) as run:
            resp = app.app.test_client().get(url)
        return resp, run

    def test_returns_attempts_from_the_real_node_fold(self):
        row = {"at": "2026-11-15T10:00:00.000Z", "mode": "on", "key": "stalled/classify", "phase": "result", "action": "replay", "outcome": "REPLAY-RUNG",
               "rung": 4, "result": "replayed: PASS", "reason": "no score yet"}
        with tempfile.TemporaryDirectory() as tmp:
            ledger = Path(tmp) / "ledger.jsonl"
            ledger.write_text(json.dumps(row) + "\n")
            with mock.patch.dict(os.environ, {"ATOMIZER_LEDGER_PATH": str(ledger), "ATOMIZER_CASES_DIR": str(Path(tmp) / "cases")}):
                resp = app.app.test_client().get("/api/atomizer/attempts")
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        attempt = body["stages"][0]["attempts"][0]
        self.assertEqual((attempt["rung"], attempt["result"], attempt["reason"]), (4, "replayed: PASS", "no score yet"))
        self.assertIn("skipped", body)

    def test_passes_the_stage_as_one_argument(self):
        done = subprocess.CompletedProcess([], 0, stdout='{"stages": []}', stderr="")
        _, run = self._get("/api/atomizer/attempts?stage=a%2Fb%3Brm", return_value=done)
        self.assertEqual(run.call_args.args[0][2:], ["--stage", "a/b;rm"])

    def test_cli_failures_are_not_reported_as_no_attempts(self):
        for kwargs in (
            {"return_value": subprocess.CompletedProcess([], 1, stdout="", stderr="boom")},
            {"return_value": subprocess.CompletedProcess([], 0, stdout="not json", stderr="")},
            {"side_effect": subprocess.TimeoutExpired("node", 15)},
            {"side_effect": FileNotFoundError("node")},
        ):
            resp, _ = self._get("/api/atomizer/attempts", **kwargs)
            self.assertEqual(resp.status_code, 502, kwargs)
            self.assertTrue(resp.get_json()["error"])

    def test_serves_the_page(self):
        resp = app.app.test_client().get("/atomizer")
        self.assertEqual(resp.status_code, 200)
        self.assertIn(b"Task atomizer attempts", resp.data)
        resp.close()


if __name__ == "__main__":
    unittest.main()
