"""FF-1/1c: POST /api/pin-task forwards an optional project to the pin CLI.

Run: .venv/bin/python -m unittest python.dashboard.test_pin_task_project -v
"""
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402
from routes import instances  # noqa: E402


class TestPinTaskForwardsProject(unittest.TestCase):
    def test_unregistered_project_is_forwarded_and_answers_409_with_reason(self):
        calls = []

        def fake_run(args):
            calls.append(list(args))
            return 409, {"error": "project /nope is not registered in projects.json; the pin is refused"}

        app.app.config["TESTING"] = True
        with patch.object(instances, "_run_pinned_lane_cli", side_effect=fake_run):
            resp = app.app.test_client().post(
                "/api/pin-task",
                json={"taskId": "T1", "laneId": "worker-cloud", "project": "/nope"},
            )
        self.assertEqual(calls, [["pin", "T1", "worker-cloud", "--project", "/nope"]])
        self.assertEqual(resp.status_code, 409)
        self.assertIn("is not registered", resp.get_json()["error"])


if __name__ == "__main__":
    unittest.main()
