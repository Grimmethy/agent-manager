"""Tests for the archive route rules (HUB1128): queue-owner resolution, terminal-folder refusal,
and live-claim gating on queue/review/ and queue/drafting/.

Run: python -m unittest test.dashboard.test_archive_route -v
"""
import json
import sys
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent.parent.parent / "python" / "dashboard"))

import app  # noqa: E402


class ArchiveRouteTest(unittest.TestCase):
    """Test the archive route's queue-owner and live-claim rules."""

    def setUp(self):
        self._tmp = TemporaryDirectory()
        root = Path(self._tmp.name)
        self.queue = root / "queue"
        self.instances = root / "instances"
        for s in ("done", "adhoc", "coordinating", "blocked", "pending", "drafting",
                  "done/_superseded", "done/_archived_no_action", "review"):
            (self.queue / s).mkdir(parents=True, exist_ok=True)
        self.instances.mkdir(parents=True)
        self._patches = [
            mock.patch.object(app, "queue_dir", return_value=self.queue),
            mock.patch.object(app, "instances_dir", return_value=self.instances),
            mock.patch.object(app, "_record_manual_requeue", return_value=None),
        ]
        for p in self._patches:
            p.start()
        self.client = app.app.test_client()

    def tearDown(self):
        for p in self._patches:
            p.stop()
        self._tmp.cleanup()

    def _write_task(self, state, task_id, extra=None):
        """Write a task file in the given state folder."""
        task = {"id": task_id, "title": f"Task {task_id}"}
        if extra:
            task.update(extra)
        (self.queue / state / f"{task_id}.json").write_text(json.dumps(task))
        return task

    def _write_instance(self, instance_id, current_task_id, status="working", last_heartbeat=None):
        """Write an instance file."""
        if last_heartbeat is None:
            last_heartbeat = datetime.now(timezone.utc).isoformat()
        inst = {
            "instanceId": instance_id,
            "status": status,
            "currentTaskId": current_task_id,
            "lastHeartbeat": last_heartbeat,
        }
        (self.instances / f"{instance_id}.json").write_text(json.dumps(inst))
        return inst

    # --- Test 1: review/ item with no live claim is archived ---

    def test_review_item_no_live_claim_is_archived(self):
        """A review/ item with no live instance claim is archived and leaves queue/review/."""
        self._write_task("review", "task-1")
        resp = self.client.post("/api/task/review/task-1/archive")
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        self.assertFalse(
            (self.queue / "review" / "task-1.json").exists(),
            "the source file must be removed",
        )
        self.assertTrue(
            (self.queue / "done" / "_archived_no_action" / "task-1.json").is_file(),
            "the task must land in _archived_no_action/",
        )

    # --- Test 2: review/ item held by a live instance returns 409 ---

    def test_review_item_held_by_live_instance_returns_409(self):
        """A review/ item held by a live instance returns 409 with lane and folder named."""
        self._write_task("review", "task-2")
        self._write_instance("worker-1", "task-2", status="working",
                            last_heartbeat=datetime.now(timezone.utc).isoformat())
        resp = self.client.post("/api/task/review/task-2/archive")
        self.assertEqual(resp.status_code, 409, resp.get_data(as_text=True))
        body = json.loads(resp.get_data(as_text=True))
        self.assertIn("error", body)
        self.assertIn("folder", body)
        self.assertIn("holdingLane", body)
        self.assertEqual(body["folder"], "queue/review")
        self.assertEqual(body["holdingLane"], "worker-1")
        self.assertTrue(
            (self.queue / "review" / "task-2.json").exists(),
            "the source file must NOT be removed",
        )

    # --- Test 3: review/ item with stale claim is archived ---

    def test_review_item_stale_claim_is_archived(self):
        """A review/ item whose claim is stale (older than threshold) is archived."""
        self._write_task("review", "task-3")
        # Stale claim: older than WORKING_STALE_SECONDS (1200 seconds)
        stale_time = (datetime.now(timezone.utc) - timedelta(seconds=1800)).isoformat()
        self._write_instance("worker-2", "task-3", status="working", last_heartbeat=stale_time)
        resp = self.client.post("/api/task/review/task-3/archive")
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        self.assertFalse(
            (self.queue / "review" / "task-3.json").exists(),
            "the source file must be removed",
        )
        self.assertTrue(
            (self.queue / "done" / "_archived_no_action" / "task-3.json").is_file(),
            "the task must land in _archived_no_action/",
        )

    # --- Test 4: item moved after request is found via queue-owner ---

    def test_moved_item_found_via_queue_owner(self):
        """An item moved to a different folder is found via _find_task_record_anywhere and archived from its real folder."""
        # Write the task in pending (the "real" location), but request archive from review (wrong)
        self._write_task("pending", "task-4")
        resp = self.client.post("/api/task/review/task-4/archive")
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        self.assertFalse(
            (self.queue / "pending" / "task-4.json").exists(),
            "the source file (in pending/) must be removed",
        )
        self.assertTrue(
            (self.queue / "done" / "_archived_no_action" / "task-4.json").is_file(),
            "the task must land in _archived_no_action/",
        )

    # --- Test 5: done/ and _archived_/ items return 409 ---

    def test_done_item_returns_409(self):
        """A done/ item returns 409 with holdingLane null."""
        self._write_task("done", "task-5")
        resp = self.client.post("/api/task/done/task-5/archive")
        self.assertEqual(resp.status_code, 409, resp.get_data(as_text=True))
        body = json.loads(resp.get_data(as_text=True))
        self.assertIn("error", body)
        self.assertIn("folder", body)
        self.assertIn("holdingLane", body)
        self.assertEqual(body["holdingLane"], None)
        self.assertEqual(body["folder"], "queue/done")

    def test_archived_item_returns_409(self):
        """An already-archived item returns 409."""
        self._write_task("done/_archived_no_action", "task-6")
        resp = self.client.post("/api/task/done/task-6/archive")
        self.assertEqual(resp.status_code, 409, resp.get_data(as_text=True))
        body = json.loads(resp.get_data(as_text=True))
        self.assertIn("error", body)
        self.assertIn("folder", body)
        self.assertIn("holdingLane", body)
        self.assertEqual(body["holdingLane"], None)
        self.assertIn("queue/done/_archived_no_action", body["folder"])


if __name__ == "__main__":
    unittest.main()
