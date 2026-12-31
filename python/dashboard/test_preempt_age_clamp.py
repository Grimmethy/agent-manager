"""A task file dated in the future (mtime or claimedAt) must not yield a negative age.

Run: python3 -m unittest python.dashboard.test_preempt_age_clamp
"""
import json
import os
import sys
import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import chat_preempt  # noqa: E402


class TestPreemptAgeClamp(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.inst = self.root / "instances"
        self.inst.mkdir()
        self.qdir = self.root / "queue"
        (self.qdir / "drafting" / "reviewer").mkdir(parents=True)
        self.pids = self.root / "pids"
        self.pids.mkdir()
        (self.inst / "reviewer.json").write_text(json.dumps({"currentTaskId": "t1"}))
        self.task = self.qdir / "drafting" / "reviewer" / "t1.json"

    def _resolve(self):
        return chat_preempt._age_gated_lane_target(
            "reviewer", self.inst, self.qdir, {}, self.pids, {"reviewer"})

    def test_future_mtime_gives_non_negative_age(self):
        self.task.write_text(json.dumps({"id": "t1"}))
        future = time.time() + 3600
        os.utime(self.task, (future, future))
        _, _, _, started = self._resolve()
        self.assertIsNotNone(started)
        self.assertLessEqual(started, time.time())
        self.assertGreaterEqual(int(time.time() - started), 0)

    def test_future_claimed_at_gives_non_negative_age(self):
        future_iso = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
        self.task.write_text(json.dumps({"id": "t1", "claimedAt": future_iso}))
        _, _, _, started = self._resolve()
        self.assertIsNotNone(started)
        self.assertLessEqual(started, time.time())
        self.assertGreaterEqual(int(time.time() - started), 0)

    def test_future_dated_lane_kill_decision_matches_age_zero(self):
        self.task.write_text(json.dumps({"id": "t1"}))
        future = time.time() + 3600
        os.utime(self.task, (future, future))
        _, _, _, started = self._resolve()
        now = time.time()
        max_age = 900
        decided = chat_preempt._preempt_decision("reviewer", 4242, started, now, max_age)
        at_zero = chat_preempt._preempt_decision("reviewer", 4242, now, now, max_age)
        self.assertEqual(decided, at_zero)


if __name__ == "__main__":
    unittest.main()
