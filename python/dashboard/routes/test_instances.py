"""Tests for the pin-lane and unpin-lane endpoints (routes/instances.py).

Covers the two new operator endpoints:
  1. POST /api/instances/<instance_id>/pin-lane with a taskId
  2. POST /api/instances/<instance_id>/unpin-lane

Run: python -m unittest python.dashboard.routes.test_instances -v
"""
import json
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent.parent))

import app  # noqa: E402


class PinLaneTestBase(unittest.TestCase):
    def setUp(self):
        self._tmp = TemporaryDirectory()
        root = Path(self._tmp.name)
        self.inst = root / "instances"
        self.queue = root / "queue"
        (self.inst / ".model-locks").mkdir(parents=True)
        (self.queue / "drafting" / "worker-1").mkdir(parents=True)
        (self.queue / "pending").mkdir(parents=True)
        self._patches = [
            mock.patch.object(app, "instances_dir", return_value=self.inst),
            mock.patch.object(app, "queue_dir", return_value=self.queue),
        ]
        for p in self._patches:
            p.start()
        self.client = app.app.test_client()

    def tearDown(self):
        for p in self._patches:
            p.stop()
        self._tmp.cleanup()

    def _hb(self, lane, *, status, pass_, pid, task_id, extra=None):
        hb = {
            "instanceId": lane,
            "pid": pid,
            "status": status,
            "currentPass": pass_,
            "currentTaskId": task_id,
            "lastHeartbeat": "2026-01-01T00:00:00Z",
            "stateSince": "2026-01-01T00:00:00Z",
        }
        hb.update(extra or {})
        (self.inst / f"{lane}.json").write_text(json.dumps(hb), encoding="utf-8")


class ApiPinLaneRouteTest(PinLaneTestBase):
    def _post_pin(self, instance_id, task_id):
        return self.client.post(
            f"/api/instances/{instance_id}/pin-lane",
            data=json.dumps({"taskId": task_id}),
            content_type="application/json",
        )

    def test_pins_the_lane_and_returns_200_with_lane_state(self):
        self._hb("worker-1", status="idle", pass_="idle", pid=None, task_id=None)

        resp = self._post_pin("worker-1", "t-new")

        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        body = resp.get_json()
        self.assertEqual(body["instanceId"], "worker-1")
        self.assertTrue(body["pinned"])
        self.assertEqual(body["pinnedLane"], "t-new")
        self.assertIn("pinnedAt", body)
        self.assertEqual(body["status"], "working")
        self.assertEqual(body["currentTaskId"], "t-new")
        # The heartbeat file should be updated with the pin
        hb = json.loads((self.inst / "worker-1.json").read_text())
        self.assertEqual(hb["pinnedLane"], "t-new")
        self.assertIn("pinnedAt", hb)

    def test_missing_task_id_returns_400(self):
        self._hb("worker-1", status="idle", pass_="idle", pid=None, task_id=None)

        resp = self.client.post(
            "/api/instances/worker-1/pin-lane",
            data=json.dumps({}),
            content_type="application/json",
        )

        self.assertEqual(resp.status_code, 400, resp.get_data(as_text=True))
        body = json.loads(resp.get_data(as_text=True))
        self.assertIn("taskId", body.get("description", "").lower())

    def test_already_pinned_lane_returns_400(self):
        self._hb("worker-1", status="working", pass_="implement", pid=123, task_id="t-old",
                 extra={"pinnedLane": "t-old", "pinnedAt": "2026-01-01T00:00:00Z"})

        resp = self._post_pin("worker-1", "t-new")

        self.assertEqual(resp.status_code, 400, resp.get_data(as_text=True))
        body = json.loads(resp.get_data(as_text=True))
        self.assertIn("already pinned", body.get("description", "").lower())

    def test_invalid_instance_id_returns_404(self):
        self._hb("worker-1", status="idle", pass_="idle", pid=None, task_id=None)

        resp = self._post_pin("nonexistent-lane", "t-new")

        self.assertEqual(resp.status_code, 404, resp.get_data(as_text=True))

    def test_pins_to_nonexistent_lane_returns_404(self):
        resp = self._post_pin("reviewer", "t-new")

        self.assertEqual(resp.status_code, 404, resp.get_data(as_text=True))


class ApiUnpinLaneRouteTest(PinLaneTestBase):
    def _post_unpin(self, instance_id):
        return self.client.post(
            f"/api/instances/{instance_id}/unpin-lane",
            data=json.dumps({}),
            content_type="application/json",
        )

    def test_unpins_the_lane_and_returns_200_with_updated_state(self):
        self._hb("worker-1", status="working", pass_="implement", pid=123, task_id="t-old",
                 extra={"pinnedLane": "t-old", "pinnedAt": "2026-01-01T00:00:00Z"})

        resp = self._post_unpin("worker-1")

        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        body = resp.get_json()
        self.assertEqual(body["instanceId"], "worker-1")
        self.assertFalse(body["pinned"])
        self.assertIsNone(body["pinnedLane"])
        self.assertEqual(body["status"], "working")
        self.assertEqual(body["currentTaskId"], "t-old")
        # The heartbeat file should have the pin removed
        hb = json.loads((self.inst / "worker-1.json").read_text())
        self.assertNotIn("pinnedLane", hb)
        self.assertNotIn("pinnedAt", hb)

    def test_unpinning_unpinned_lane_returns_400(self):
        self._hb("worker-1", status="idle", pass_="idle", pid=None, task_id=None)

        resp = self._post_unpin("worker-1")

        self.assertEqual(resp.status_code, 400, resp.get_data(as_text=True))
        body = json.loads(resp.get_data(as_text=True))
        self.assertIn("not currently pinned", body.get("description", "").lower())

    def test_unpinning_invalid_instance_id_returns_404(self):
        resp = self._post_unpin("nonexistent-lane")

        self.assertEqual(resp.status_code, 404, resp.get_data(as_text=True))

    def test_unpinning_lane_without_heartbeat_returns_400(self):
        # Create a lane that exists but has no heartbeat file
        self._patches.append(mock.patch.object(app, "_worker_lane_refusal", return_value=None))

        resp = self._post_unpin("no-hb-lane")

        self.assertEqual(resp.status_code, 400, resp.get_data(as_text=True))
        body = json.loads(resp.get_data(as_text=True))
        self.assertIn("no heartbeat file", body.get("description", "").lower())


if __name__ == "__main__":
    unittest.main()
