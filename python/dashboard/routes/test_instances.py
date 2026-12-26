"""Tests for HUB1126 · 1/1: pin-lane and unpin-lane handlers on /api/instances.

Run: python -m unittest python.dashboard.routes.test_instances -v
"""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent.parent))

import app  # noqa: E402
from routes.instances import api_instance_pin_lane, api_instance_unpin_lane  # noqa: E402


# ---------------------------------------------------------------------------
# Helper tests (no Flask needed)
# ---------------------------------------------------------------------------

class TestPinLaneHelper(unittest.TestCase):
    """Pure-function behaviour of the pin/unpin helpers (patched via app module)."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.hb_dir = Path(self.tmp.name) / "instances"
        self.hb_dir.mkdir()
        self._patches = []

    def tearDown(self):
        for p in self._patches:
            p.stop()
        self.tmp.cleanup()

    def _client(self):
        app.app.config["TESTING"] = True
        return app.app.test_client()

    def test_pin_lane_404_for_unknown_instance(self):
        """Pin-lane returns 404 when the instance doesn't exist in the instances dir."""
        patches = [
            patch.object(app, "_worker_lane_refusal", return_value=None),
            patch.object(app, "instances_dir", return_value=self.hb_dir),
        ]
        self._patches = patches
        for p in patches:
            p.start()
        resp = self._client().post(
            "/api/instances/nonexistent/pin-lane",
            json={"taskId": "task-123"},
        )
        self.assertEqual(resp.status_code, 404)


# ---------------------------------------------------------------------------
# View tests (Flask test client, with app monkey-patched)
# ---------------------------------------------------------------------------

def _make_heartbeat(tmp_dir: Path, instance_id: str, status: str = "working",
                    pinned_task_id=None) -> Path:
    hb = tmp_dir / f"{instance_id}.json"
    data = {
        "instanceId": instance_id,
        "status": status,
        "lastHeartbeat": "2026-01-01T00:00:00Z",
        "pid": 1,
        "model": "qwen3:8b",
        "currentTaskId": None,
        "currentPass": None,
    }
    if pinned_task_id is not None:
        data["pinnedTaskId"] = pinned_task_id
    hb.write_text(json.dumps(data))
    return hb


class TestApiInstancePinLane(unittest.TestCase):
    """The /api/instances/<id>/pin-lane POST route."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.hb_dir = Path(self.tmp.name) / "instances"
        self.hb_dir.mkdir()
        self._patches = []

    def tearDown(self):
        for p in self._patches:
            p.stop()
        self.tmp.cleanup()

    def _client(self):
        app.app.config["TESTING"] = True
        return app.app.test_client()

    def test_successful_pin_returns_200_with_lane_and_pin_status(self):
        _make_heartbeat(self.hb_dir, "worker-3090", "working")
        patches = [
            patch.object(app, "_worker_lane_refusal", return_value=None),
            patch.object(app, "instances_dir", return_value=self.hb_dir),
        ]
        self._patches = patches
        for p in patches:
            p.start()
        resp = self._client().post(
            "/api/instances/worker-3090/pin-lane",
            json={"taskId": "task-123"},
        )
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertEqual(body["lane"], "worker-3090")
        self.assertEqual(body["pinStatus"], "pinned")
        # Verify the pin was actually written to the heartbeat file
        hb = json.loads((self.hb_dir / "worker-3090.json").read_text())
        self.assertEqual(hb["pinnedTaskId"], "task-123")

    def test_pin_on_already_pinned_lane_returns_400_with_reason(self):
        _make_heartbeat(self.hb_dir, "worker-3090", "working", pinned_task_id="existing-task")
        patches = [
            patch.object(app, "_worker_lane_refusal", return_value=None),
            patch.object(app, "instances_dir", return_value=self.hb_dir),
        ]
        self._patches = patches
        for p in patches:
            p.start()
        resp = self._client().post(
            "/api/instances/worker-3090/pin-lane",
            json={"taskId": "new-task"},
        )
        self.assertEqual(resp.status_code, 400)
        body = resp.get_json()
        self.assertIn("description", body)
        self.assertIn("already pinned", body["description"])

    def test_pin_without_task_id_returns_400_with_reason(self):
        _make_heartbeat(self.hb_dir, "worker-3090", "working")
        patches = [
            patch.object(app, "_worker_lane_refusal", return_value=None),
            patch.object(app, "instances_dir", return_value=self.hb_dir),
        ]
        self._patches = patches
        for p in patches:
            p.start()
        resp = self._client().post(
            "/api/instances/worker-3090/pin-lane",
            json={},
        )
        self.assertEqual(resp.status_code, 400)
        body = resp.get_json()
        self.assertIn("description", body)

    def test_unknown_instance_id_returns_404(self):
        patches = [
            patch.object(app, "_worker_lane_refusal", return_value=None),
            patch.object(app, "instances_dir", return_value=self.hb_dir),
        ]
        self._patches = patches
        for p in patches:
            p.start()
        resp = self._client().post(
            "/api/instances/nonexistent/pin-lane",
            json={"taskId": "task-123"},
        )
        self.assertEqual(resp.status_code, 404)


class TestApiInstanceUnpinLane(unittest.TestCase):
    """The /api/instances/<id>/unpin-lane POST route."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.hb_dir = Path(self.tmp.name) / "instances"
        self.hb_dir.mkdir()
        self._patches = []

    def tearDown(self):
        for p in self._patches:
            p.stop()
        self.tmp.cleanup()

    def _client(self):
        app.app.config["TESTING"] = True
        return app.app.test_client()

    def test_unpin_clears_pin_and_returns_200_with_lane_and_pin_status(self):
        _make_heartbeat(self.hb_dir, "worker-3090", "working", pinned_task_id="task-123")
        patches = [
            patch.object(app, "instances_dir", return_value=self.hb_dir),
        ]
        self._patches = patches
        for p in patches:
            p.start()
        resp = self._client().post("/api/instances/worker-3090/unpin-lane")
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertEqual(body["lane"], "worker-3090")
        self.assertEqual(body["pinStatus"], "unpinned")
        # Verify the pin was actually cleared from the heartbeat file
        hb = json.loads((self.hb_dir / "worker-3090.json").read_text())
        self.assertNotIn("pinnedTaskId", hb)

    def test_unpin_on_already_unpinned_lane_returns_200(self):
        _make_heartbeat(self.hb_dir, "worker-3090", "working")
        patches = [
            patch.object(app, "instances_dir", return_value=self.hb_dir),
        ]
        self._patches = patches
        for p in patches:
            p.start()
        resp = self._client().post("/api/instances/worker-3090/unpin-lane")
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertEqual(body["lane"], "worker-3090")
        self.assertEqual(body["pinStatus"], "unpinned")

    def test_unknown_instance_id_returns_404(self):
        patches = [
            patch.object(app, "instances_dir", return_value=self.hb_dir),
        ]
        self._patches = patches
        for p in patches:
            p.start()
        resp = self._client().post("/api/instances/nonexistent/unpin-lane")
        self.assertEqual(resp.status_code, 404)


class TestRefusedLaneRejectedBeforeWrite(unittest.TestCase):
    """A refused lane is rejected before any write (worker_lane_refusal check)."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.hb_dir = Path(self.tmp.name) / "instances"
        self.hb_dir.mkdir()
        self._patches = []

    def tearDown(self):
        for p in self._patches:
            p.stop()
        self.tmp.cleanup()

    def _client(self):
        app.app.config["TESTING"] = True
        return app.app.test_client()

    def test_pin_lane_refused_before_write(self):
        refusal_msg = "lane is opted out"
        patches = [
            patch.object(app, "_worker_lane_refusal", return_value=refusal_msg),
            patch.object(app, "instances_dir", return_value=self.hb_dir),
        ]
        self._patches = patches
        for p in patches:
            p.start()
        resp = self._client().post(
            "/api/instances/worker-3090/pin-lane",
            json={"taskId": "task-123"},
        )
        self.assertEqual(resp.status_code, 404)
        body = resp.get_json()
        self.assertEqual(body["description"], refusal_msg)
        # Verify no heartbeat file was written
        self.assertFalse((self.hb_dir / "worker-3090.json").exists())


if __name__ == "__main__":
    unittest.main()
