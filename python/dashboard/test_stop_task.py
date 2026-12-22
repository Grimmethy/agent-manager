"""Tests for POST /api/instances/<lane>/stop-task (2026-12-20, owner: "We need you to be able to kill a task in progress").

Every kill here goes to a STUB (chat_preempt.os.kill is patched); no real signal is ever sent and no real process is started.

Run (from the repo root): .venv/bin/python -m unittest python.dashboard.test_stop_task -v
"""
import json
import os
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402

FAKE_PID = 987654


class StopTaskBase(unittest.TestCase):
    def setUp(self):
        self._tmp = TemporaryDirectory()
        root = Path(self._tmp.name)
        self.inst = root / "instances"
        self.queue = root / "queue"
        (self.inst / ".model-locks").mkdir(parents=True)
        for d in ("pending", "review", "done/_archived_no_action", "drafting/worker-1", "drafting/worker-p40"):
            (self.queue / d).mkdir(parents=True)
        self.kill = mock.Mock()
        self._patches = [
            mock.patch.object(app, "instances_dir", return_value=self.inst),
            mock.patch.object(app, "queue_dir", return_value=self.queue),
            mock.patch.dict(os.environ, {"HOME": str(root)}),
            mock.patch("chat_preempt.os.kill", self.kill),   # the STUB: nothing is ever signalled
        ]
        for p in self._patches:
            p.start()
        self.client = app.app.test_client()

    def tearDown(self):
        for p in self._patches:
            p.stop()
        self._tmp.cleanup()

    def _hb(self, lane, *, status="working", pass_="implement", pid=FAKE_PID, task_id="t-1", extra=None):
        d = {"instanceId": lane, "pid": pid, "status": status, "currentPass": pass_, "currentTaskId": task_id,
             "lastHeartbeat": "2999-01-01T00:00:00Z", "stateSince": "2026-01-01T00:00:00Z"}
        d.update(extra or {})
        (self.inst / f"{lane}.json").write_text(json.dumps(d), encoding="utf-8")

    def _task(self, folder, task_id, extra=None):
        obj = {"id": task_id, "title": f"Task {task_id}", "source": "adhoc", "retries": 1, "attempts": 2, "history": []}
        obj.update(extra or {})
        p = self.queue / folder / f"{task_id}.json"
        p.write_text(json.dumps(obj), encoding="utf-8")
        return p

    def _stop(self, lane="worker-1", **body):
        return self.client.post(f"/api/instances/{lane}/stop-task", json=body)


class StopTaskWorkerTest(StopTaskBase):
    def test_kills_the_child_and_puts_the_task_back_with_an_operator_stopped_line(self):
        self._hb("worker-1")
        self._task("drafting/worker-1", "t-1")
        r = self._stop(reason="wrong task")
        self.assertEqual(r.status_code, 200)
        j = r.get_json()
        self.assertTrue(j["killed"])
        self.assertEqual(j["taskId"], "t-1")
        self.assertFalse(j["archived"])
        self.kill.assert_called_once()
        self.assertEqual(self.kill.call_args[0][0], FAKE_PID)
        self.assertFalse((self.queue / "drafting" / "worker-1" / "t-1.json").exists())
        rec = json.loads((self.queue / "pending" / "t-1.json").read_text())
        line = [h for h in rec["history"] if h["stage"] == "operator-stopped"]
        self.assertEqual(len(line), 1)
        self.assertIn("wrong task", line[0]["detail"])
        self.assertIn("worker-1", line[0]["detail"])
        self.assertNotIn("operator-preempted", [h["stage"] for h in rec["history"]])

    def test_no_retry_is_counted(self):
        self._hb("worker-1")
        self._task("drafting/worker-1", "t-1")
        self._stop()
        rec = json.loads((self.queue / "pending" / "t-1.json").read_text())
        self.assertEqual((rec["retries"], rec["attempts"]), (1, 2))
        self.assertEqual([h["stage"] for h in rec["history"]], ["operator-stopped"])

    def test_matching_task_id_is_accepted_and_a_different_one_is_refused_without_a_kill(self):
        self._hb("worker-1")
        self._task("drafting/worker-1", "t-1")
        r = self._stop(taskId="t-other")
        self.assertEqual(r.status_code, 409)
        self.assertFalse(r.get_json()["killed"])
        self.assertIn("t-other", r.get_json()["message"])
        self.kill.assert_not_called()
        self.assertTrue((self.queue / "drafting" / "worker-1" / "t-1.json").is_file())
        r = self._stop(taskId="t-1")
        self.assertTrue(r.get_json()["killed"])
        self.kill.assert_called_once()

    def test_archive_true_archives_after_the_kill_through_the_archive_route(self):
        self._hb("worker-1")
        self._task("drafting/worker-1", "t-1")
        order = []
        self.kill.side_effect = lambda *a: order.append(("kill", (self.queue / "pending" / "t-1.json").exists()))
        r = self._stop(archive=True, reason="not wanted")
        j = r.get_json()
        self.assertTrue(j["killed"])
        self.assertTrue(j["archived"], j)
        self.assertEqual(order, [("kill", True)])    # killed with the task already back in pending/, archived after
        self.assertFalse((self.queue / "pending" / "t-1.json").exists())
        rec = json.loads((self.queue / "done" / "_archived_no_action" / "t-1.json").read_text())
        stages = [h["stage"] for h in rec["history"]]
        self.assertEqual(stages[0], "operator-stopped")
        self.assertIn("abandoned", stages)
        self.assertEqual(rec["terminalDisposition"], "abandoned")
        self.assertEqual(rec["manualArchive"]["reason"], "not wanted")

    def test_archive_false_or_absent_leaves_the_task_queued(self):
        self._hb("worker-1")
        self._task("drafting/worker-1", "t-1")
        self._stop(archive=False)
        self.assertTrue((self.queue / "pending" / "t-1.json").is_file())
        self.assertFalse(list((self.queue / "done" / "_archived_no_action").iterdir()))

    def test_archive_must_be_a_boolean(self):
        self._hb("worker-1")
        self._task("drafting/worker-1", "t-1")
        self.assertEqual(self._stop(archive="yes").status_code, 400)
        self.kill.assert_not_called()

    def test_idle_lane_answers_killed_false_with_a_message(self):
        self._hb("worker-1", status="idle", pass_="idle", pid=None, task_id=None)
        r = self._stop(archive=True)
        self.assertEqual(r.status_code, 200)
        j = r.get_json()
        self.assertFalse(j["killed"])
        self.assertFalse(j["archived"])
        self.assertIn("idle", j["message"])
        self.kill.assert_not_called()

    def test_unknown_lane_is_404(self):
        for lane in ("worker-nope", "watchdog", "nonsense"):
            self.assertEqual(self._stop(lane).status_code, 404, lane)
        self.kill.assert_not_called()

    def test_opted_out_lane_is_refused_and_never_killed(self):
        self._hb("worker-kaggle", extra={"assignable": False})
        r = self._stop("worker-kaggle")
        self.assertEqual(r.status_code, 404)
        self.assertIn("opts out", r.get_json()["error"] if r.is_json and "error" in r.get_json() else r.get_data(as_text=True))
        self.kill.assert_not_called()

    def test_assign_task_still_refuses_the_reviewer(self):
        self._hb("reviewer", pass_="vote", task_id="t-1")
        r = self.client.post("/api/instances/reviewer/assign-task", json={"taskId": "t-1"})
        self.assertEqual(r.status_code, 404)
        self.kill.assert_not_called()


class StopTaskReviewerTest(StopTaskBase):
    def test_reviewer_is_stopped_and_its_task_stays_in_review_with_a_line(self):
        self._hb("reviewer", pass_="vote", task_id="r-1")
        self._task("review", "r-1")
        r = self._stop("reviewer")
        j = r.get_json()
        self.assertTrue(j["killed"])
        self.assertEqual(j["taskId"], "r-1")
        self.kill.assert_called_once()
        rec = json.loads((self.queue / "review" / "r-1.json").read_text())
        self.assertEqual([h["stage"] for h in rec["history"]], ["operator-stopped"])
        self.assertEqual(rec["retries"], 1)
        self.assertFalse((self.queue / "pending" / "r-1.json").exists())

    def test_reviewer_without_a_heartbeat_is_404(self):
        self.assertEqual(self._stop("reviewer").status_code, 404)


if __name__ == "__main__":
    unittest.main()
