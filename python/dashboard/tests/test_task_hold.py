"""Tests for the hold and release routes in python/dashboard/routes/task.py.

Run: python3 python/dashboard/tests/test_task_hold.py -v
"""
import json
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))  # python/dashboard

from flask import Flask  # noqa: E402
from routes.task import task_bp  # noqa: E402


class HoldReleaseRoutesTest(unittest.TestCase):
    def setUp(self):
        self._tmp = TemporaryDirectory()
        self.qdir = Path(self._tmp.name) / "queue"
        for state in ("pending", "adhoc", "blocked"):
            (self.qdir / state).mkdir(parents=True)
        app = Flask(__name__)
        app.register_blueprint(task_bp)
        self.client = app.test_client()
        self._patch = mock.patch("routes.task._qdir_for_request", return_value=(self.qdir, None))
        self._patch.start()

    def tearDown(self):
        self._patch.stop()
        self._tmp.cleanup()

    def _write(self, state, task_id, extra=None):
        task = {"id": task_id, "status": "pending", "history": [], **(extra or {})}
        (self.qdir / state / f"{task_id}.json").write_text(json.dumps(task), encoding="utf-8")

    def _read(self, state, task_id):
        return json.loads((self.qdir / state / f"{task_id}.json").read_text(encoding="utf-8"))

    def _hold(self, state, task_id, body):
        return self.client.post(f"/api/task/{state}/{task_id}/hold", json=body)

    def _release(self, state, task_id):
        return self.client.post(f"/api/task/{state}/{task_id}/release", json={})

    # --- hold: state gate ---

    def test_hold_on_blocked_task_returns_409(self):
        self._write("blocked", "t1")
        resp = self._hold("blocked", "t1", {"reason": "wait", "owner": "alice"})
        self.assertEqual(resp.status_code, 409)
        self.assertIsNone(self._read("blocked", "t1").get("hold"))

    def test_hold_on_missing_task_returns_404(self):
        resp = self._hold("pending", "nope", {"reason": "wait", "owner": "alice"})
        self.assertEqual(resp.status_code, 404)

    # --- hold: validation ---

    def test_empty_reason_returns_400(self):
        self._write("pending", "t1")
        resp = self._hold("pending", "t1", {"reason": "  ", "owner": "alice"})
        self.assertEqual(resp.status_code, 400)
        self.assertIsNone(self._read("pending", "t1").get("hold"))

    def test_empty_owner_returns_400(self):
        self._write("pending", "t1")
        resp = self._hold("pending", "t1", {"reason": "wait", "owner": ""})
        self.assertEqual(resp.status_code, 400)

    def test_missing_body_returns_400(self):
        self._write("pending", "t1")
        resp = self._hold("pending", "t1", {})
        self.assertEqual(resp.status_code, 400)

    # --- hold: success ---

    def test_valid_hold_on_pending_writes_hold_and_one_event(self):
        self._write("pending", "t1")
        resp = self._hold("pending", "t1", {"reason": "waiting on design", "owner": "alice"})
        self.assertEqual(resp.status_code, 200)
        task = self._read("pending", "t1")
        hold = task["hold"]
        self.assertEqual(set(hold.keys()), {"id", "active", "reason", "owner", "setAt", "skipCount"})
        self.assertEqual(hold["id"], "t1")
        self.assertIs(hold["active"], True)
        self.assertEqual(hold["reason"], "waiting on design")
        self.assertEqual(hold["owner"], "alice")
        self.assertIsInstance(hold["setAt"], str)
        self.assertEqual(hold["skipCount"], 0)
        hold_events = [e for e in task["history"] if e.get("type") == "hold"]
        self.assertEqual(len(hold_events), 1)

    def test_valid_hold_on_adhoc_is_allowed(self):
        self._write("adhoc", "t2")
        resp = self._hold("adhoc", "t2", {"reason": "r", "owner": "bob"})
        self.assertEqual(resp.status_code, 200)
        self.assertIs(self._read("adhoc", "t2")["hold"]["active"], True)

    def test_second_hold_while_active_returns_409(self):
        self._write("pending", "t1")
        self._hold("pending", "t1", {"reason": "r", "owner": "alice"})
        resp = self._hold("pending", "t1", {"reason": "r2", "owner": "bob"})
        self.assertEqual(resp.status_code, 409)

    # --- release ---

    def test_release_sets_active_false_and_appends_release_event(self):
        self._write("pending", "t1")
        self._hold("pending", "t1", {"reason": "r", "owner": "alice"})
        resp = self._release("pending", "t1")
        self.assertEqual(resp.status_code, 200)
        task = self._read("pending", "t1")
        self.assertIs(task["hold"]["active"], False)
        self.assertEqual(task["hold"]["reason"], "r")
        release_events = [e for e in task["history"] if e.get("type") == "release"]
        self.assertEqual(len(release_events), 1)

    def test_release_without_active_hold_returns_409(self):
        self._write("pending", "t1")
        resp = self._release("pending", "t1")
        self.assertEqual(resp.status_code, 409)

    def test_release_on_blocked_task_returns_409(self):
        self._write("blocked", "t1", {"hold": {"id": "t1", "active": True, "reason": "r", "owner": "a", "setAt": "x", "skipCount": 0}})
        resp = self._release("blocked", "t1")
        self.assertEqual(resp.status_code, 409)


if __name__ == "__main__":
    unittest.main()
