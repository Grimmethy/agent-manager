"""Tests for the critical-state route runner (routes/critical_state.py): no fixed timeout on the node call.

Run: .venv/bin/python -m unittest python.dashboard.tests.test_critical_state_runner -v
"""
import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from routes import critical_state as route  # noqa: E402


class RunnerTest(unittest.TestCase):
    def test_run_node_passes_env_and_no_timeout(self):
        done = subprocess.CompletedProcess(["node"], 0, "{}", "")
        with mock.patch.object(route.subprocess, "run", return_value=done) as run:
            route._run_node("status")
        self.assertNotIn("timeout", run.call_args.kwargs)
        self.assertIn("env", run.call_args.kwargs)

    def test_answer_returns_error_shape_when_node_cannot_start(self):
        with mock.patch.object(route.subprocess, "run", side_effect=FileNotFoundError("node not found")):
            data, code, err = route._answer(None, "status")
        self.assertIsNone(data)
        self.assertIsNone(code)
        self.assertIn("node not found", err)


if __name__ == "__main__":
    unittest.main()
