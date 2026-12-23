"""Route test: a refused assign-task (src/pinned-lane-cli.js assign refuses) returns 409,
writes no pinnedWorker stamp, and records an assign-refused history event.

Run: cd python/dashboard && python3 -m unittest test_assign_task_refused -v
"""
import json
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402


class AssignRefusedTest(unittest.TestCase):
    def setUp(self):
        self._tmp = TemporaryDirectory()
        root = Path(self._tmp.name)
        self.inst = root / "instances"
        self.queue = root / "queue"
        (self.inst / ".model-locks").mkdir(parents=True)
        (self.queue / "pending").mkdir(parents=True)
        (self.queue / "drafting" / "worker-x").mkdir(parents=True)
        self.task = self.queue / "pending" / "T-1.json"
        self.task.write_text(json.dumps({"id": "T-1", "history": []}), encoding="utf-8")
        view = next(f for f in app.app.view_functions.values() if getattr(f, "__name__", "") == "api_instance_assign_task")
        fake_cli = mock.Mock(return_value=(409, {"error": "lane worker-x is switched off"}))
        self._patches = [
            mock.patch.object(app, "instances_dir", return_value=self.inst),
            mock.patch.object(app, "queue_dir", return_value=self.queue),
            mock.patch.object(app, "_worker_lane_refusal", return_value=None),
            mock.patch.dict(view.__globals__, {"_run_pinned_lane_cli": fake_cli}),
        ]
        for p in self._patches:
            p.start()
        self.client = app.app.test_client()

    def tearDown(self):
        for p in self._patches:
            p.stop()
        self._tmp.cleanup()

    def test_refused_assignment_is_409_with_no_stamp_and_an_assign_refused_event(self):
        r = self.client.post("/api/instances/worker-x/assign-task", json={"taskId": "T-1"})
        self.assertEqual(r.status_code, 409)
        self.assertIn("switched off", r.get_json()["error"])
        data = json.loads(self.task.read_text(encoding="utf-8"))
        self.assertNotIn("pinnedWorker", data)
        self.assertTrue(any(h.get("stage") == "assign-refused" for h in data["history"]))


if __name__ == "__main__":
    unittest.main()
