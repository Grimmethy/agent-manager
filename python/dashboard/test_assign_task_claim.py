"""Route tests: the assign route never writes a stale pending copy back, and a pin that will be refused stops nothing.

The pin call (src/pinned-lane-cli.js assign) is stubbed. Each stub moves queue/pending/<id>.json into a lane's drafting/ while 'the pin is
running', the way a worker claims the task meanwhile. Run: cd python/dashboard && python3 -m unittest test_assign_task_claim -v
"""
import json
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402


class AssignClaimTestBase(unittest.TestCase):
    def setUp(self):
        self._tmp = TemporaryDirectory()
        root = Path(self._tmp.name)
        self.inst = root / "instances"
        self.queue = root / "queue"
        (self.inst / ".model-locks").mkdir(parents=True)
        (self.queue / "pending").mkdir(parents=True)
        (self.queue / "drafting" / "worker-x").mkdir(parents=True)
        self.pending = self.queue / "pending" / "T-1.json"
        self.pending.write_text(json.dumps({"id": "T-1", "history": []}), encoding="utf-8")
        self.claimed = self.queue / "drafting" / "worker-x" / "T-1.json"
        self.view = next(f for f in app.app.view_functions.values() if getattr(f, "__name__", "") == "api_instance_assign_task")
        self.relocate = mock.Mock(return_value={"found": True, "already_here": False})
        self.kill = mock.Mock(return_value={"killed": False, "taskId": None})
        self._patches = [
            mock.patch.object(app, "instances_dir", return_value=self.inst),
            mock.patch.object(app, "queue_dir", return_value=self.queue),
            mock.patch.object(app, "_worker_lane_refusal", return_value=None),
            mock.patch.object(app, "_relocate_task_to_pending", self.relocate),
            mock.patch.object(app, "_kill_and_requeue_instance", self.kill),
        ]
        for p in self._patches:
            p.start()
        self.client = app.app.test_client()

    def tearDown(self):
        for p in self._patches:
            p.stop()
        self._tmp.cleanup()

    def _stub_cli(self, check_result, assign_result, move_during_assign):
        """Stub the CLI: the --check call answers check_result; the real assign call answers assign_result and, when move_during_assign, first
        moves the pending file into worker-x's drafting/ (the claim that races the pin)."""
        calls = []

        def fake_cli(args):
            calls.append(list(args))
            if "--check" in args:
                return check_result
            if move_during_assign:
                self.pending.rename(self.claimed)
            return assign_result

        stub = mock.Mock(side_effect=fake_cli)
        self.cli_calls = calls
        return stub

    def _post(self):
        return self.client.post("/api/instances/worker-x/assign-task", json={"taskId": "T-1"})

    def test_refused_pin_with_a_claim_during_the_call_leaves_no_pending_file(self):
        stub = self._stub_cli((409, {"error": "lane worker-x is switched off"}), (409, {"error": "x"}), move_during_assign=False)
        with mock.patch.dict(self.view.__globals__, {"_run_pinned_lane_cli": stub}):
            # The claim races the check call: a lane takes the task while the pin is being checked.
            stub.side_effect = lambda args: (self.pending.rename(self.claimed), (409, {"error": "lane worker-x is switched off"}))[1]
            r = self._post()
        self.assertEqual(r.status_code, 409)
        self.assertFalse(self.pending.exists(), "a refused assign must not recreate queue/pending/T-1.json")

    def test_successful_pin_with_a_claim_during_the_call_leaves_no_pending_file(self):
        stub = self._stub_cli((200, {"ok": True}), (200, {"ok": True}), move_during_assign=True)
        with mock.patch.dict(self.view.__globals__, {"_run_pinned_lane_cli": stub}):
            r = self._post()
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.get_json().get("note"), "task moved during assign; note skipped")
        self.assertFalse(self.pending.exists(), "a successful assign must not recreate queue/pending/T-1.json")
        self.assertTrue(self.claimed.exists())

    def test_refused_pin_stops_nothing_and_moves_nothing(self):
        # The task is running on another lane: a refused pin must not relocate it and must not kill its draft.
        # Another lane's drafting folder: the target lane's own drafting is answered by the route's no-op before the pin is checked.
        self.pending.unlink()
        (self.queue / "drafting" / "worker-y").mkdir(parents=True, exist_ok=True)
        self.claimed = self.queue / "drafting" / "worker-y" / "T-1.json"
        self.claimed.write_text(json.dumps({"id": "T-1", "history": []}), encoding="utf-8")
        stub = self._stub_cli((409, {"error": "lane worker-x is switched off"}), (409, {"error": "x"}), move_during_assign=False)
        with mock.patch.dict(self.view.__globals__, {"_run_pinned_lane_cli": stub}):
            r = self._post()
        self.assertEqual(r.status_code, 409)
        self.relocate.assert_not_called()
        self.kill.assert_not_called()
        self.assertTrue(self.claimed.exists(), "the running draft's file stays where it is")
        self.assertFalse(self.pending.exists())


if __name__ == "__main__":
    unittest.main()
