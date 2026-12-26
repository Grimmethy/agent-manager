"""Tests for chat_preempt._age_gated_lane_target: the pure target lookup for the
age-gated (reviewer) lane. The lookup must signal nothing; the caller decides the action.

Run: python3 python/dashboard/test_age_gated_lane_target.py -v
"""
import json
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402
import chat_preempt  # noqa: E402


def _fake_ts(epoch):
    return mock.Mock(timestamp=mock.Mock(return_value=epoch))


class AgeGatedLaneTargetTest(unittest.TestCase):
    def test_fresh_model_lock_gives_pid_and_start_epoch_and_signals_nothing(self):
        with TemporaryDirectory() as td:
            inst = Path(td)
            (inst / "reviewer.json").write_text("{}")
            locks = {"reviewer": {"pid": 4242, "startedAt": "2026-01-01T00:00:00Z"}}
            with mock.patch.object(app, "parse_hb_timestamp", return_value=_fake_ts(500.0)), \
                    mock.patch("os.kill") as kill:
                _hb, task_id, kill_pid, started = chat_preempt._age_gated_lane_target(
                    "reviewer", inst, None, locks, Path(td) / "pids", ("reviewer",))
            kill.assert_not_called()
        self.assertEqual(kill_pid, 4242)
        self.assertEqual(started, 500.0)
        self.assertIsNone(task_id)

    def test_no_lock_falls_back_to_task_claimed_at(self):
        with TemporaryDirectory() as td:
            inst = Path(td) / "inst"
            inst.mkdir()
            qdir = Path(td) / "queue"
            (qdir / "drafting" / "reviewer").mkdir(parents=True)
            (inst / "reviewer.json").write_text(json.dumps(
                {"status": "working", "currentPass": "review", "pid": 9999, "currentTaskId": "T1"}))
            (qdir / "drafting" / "reviewer" / "T1.json").write_text(
                json.dumps({"claimedAt": "2026-01-01T00:00:00Z"}))
            with mock.patch.object(app, "parse_hb_timestamp", return_value=_fake_ts(123.0)), \
                    mock.patch("os.kill") as kill:
                _hb, task_id, kill_pid, started = chat_preempt._age_gated_lane_target(
                    "reviewer", inst, qdir, {}, Path(td) / "pids", ("reviewer",))
            kill.assert_not_called()
        self.assertEqual(task_id, "T1")
        self.assertEqual(kill_pid, 9999)
        self.assertEqual(started, 123.0)


if __name__ == "__main__":
    unittest.main()
