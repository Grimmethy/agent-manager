"""Tests for the assign-task gate when the pinned task is still in queue/adhoc/ (the mover promotes it to pending/).

Run: python3 -m unittest python/dashboard/routes/test_assign_task_adhoc.py -v
"""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent.parent))

import app  # noqa: E402

TASK = "HUB9001-adhoc-pin"
LANE = "worker-cloud4"


class TestAssignTaskAdhoc(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.qdir = Path(self.tmp.name) / "queue"
        for sub in ("pending", "adhoc", "drafting"):
            (self.qdir / sub).mkdir(parents=True)
        app.app.config["TESTING"] = True
        self.client = app.app.test_client()
        for target, kwargs in (
            ((app, "_worker_lane_refusal"), {"return_value": None}),
            ((app, "queue_dir"), {"return_value": self.qdir}),
            ((app, "_relocate_task_to_pending"), {"return_value": {"found": True, "already_here": True}}),
            (("routes.instances", "_run_pinned_lane_cli"), {"return_value": (200, {})}),
        ):
            owner, name = target
            p = patch.object(owner, name, **kwargs) if not isinstance(owner, str) else patch(f"{owner}.{name}", **kwargs)
            p.start()
            self.addCleanup(p.stop)

    def _write_adhoc(self, depends_on):
        path = self.qdir / "adhoc" / f"{TASK}.json"
        path.write_text(json.dumps({"id": TASK, "dependsOn": depends_on}), encoding="utf-8")
        return path

    def _pin(self):
        return self.client.post(f"/api/instances/{LANE}/assign-task", json={"taskId": TASK})

    def test_ready_adhoc_task_is_promoted_and_pin_succeeds(self):
        adhoc_path = self._write_adhoc([])

        def fake_mover(args, **kwargs):
            self.assertEqual(args[-2:], ["--promote-adhoc", TASK])
            (self.qdir / "pending" / f"{TASK}.json").write_text(adhoc_path.read_text(encoding="utf-8"), encoding="utf-8")
            adhoc_path.unlink()
            return subprocess.CompletedProcess(args, 0, stdout="queued\n", stderr="")

        with patch("routes.instances.subprocess.run", side_effect=fake_mover):
            resp = self._pin()
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        self.assertTrue((self.qdir / "pending" / f"{TASK}.json").is_file())
        self.assertFalse(adhoc_path.exists())

    def test_adhoc_task_with_unmerged_dependency_is_refused_and_stays(self):
        adhoc_path = self._write_adhoc(["HUB9000-dep"])
        fake = subprocess.CompletedProcess([], 1, stdout="", stderr="")
        with patch("routes.instances.subprocess.run", return_value=fake):
            resp = self._pin()
        self.assertEqual(resp.status_code, 409)
        self.assertIn("waits for HUB9000-dep", resp.get_data(as_text=True))
        self.assertTrue(adhoc_path.is_file())
        self.assertFalse((self.qdir / "pending" / f"{TASK}.json").exists())

    def test_task_in_no_folder_is_404_as_before(self):
        with patch("routes.instances.subprocess.run") as run:
            resp = self._pin()
        self.assertEqual(resp.status_code, 404)
        self.assertIn("was not found in pending/ or any worker's drafting/", resp.get_data(as_text=True))
        run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
