"""assignable_cache.py (task adhoc-the-workers-tab-fetches-the-assignable-task-list-...-1796124166626): the assign-task list of a
lane is scanned once per queue state, the hub lookup is done once per task for every lane, and a change in the queue re-runs both.

Run: .venv/bin/python -m unittest python.dashboard.test_assignable_cache -v
"""
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import assignable_cache  # noqa: E402


class FakeScanner:
    def __init__(self, items_by_lane):
        self.items_by_lane = items_by_lane
        self.calls = []
        self.hub_calls = []

    def scan(self, qdir, lane):
        self.calls.append(lane)
        return [dict(i) for i in self.items_by_lane[lane]]

    def hub(self, task_id):
        self.hub_calls.append(task_id)
        return {"label": "HUB" + task_id}


class TestAssignableItems(unittest.TestCase):
    def setUp(self):
        assignable_cache.clear()
        self.q = "/q"
        self.f = FakeScanner({"worker-3090": [{"id": "a"}, {"id": "b"}], "worker-tuner": [{"id": "a"}, {"id": "c"}]})

    def get(self, lane, sig):
        return assignable_cache.assignable_items(self.q, lane, sig, self.f.scan, self.f.hub)

    def test_unchanged_queue_scans_once_per_lane_and_looks_each_hub_up_once(self):
        first = self.get("worker-3090", 1)
        self.get("worker-tuner", 1)
        self.get("worker-3090", 1)
        again = self.get("worker-tuner", 1)
        self.assertEqual(self.f.calls, ["worker-3090", "worker-tuner"])
        self.assertEqual(sorted(self.f.hub_calls), ["a", "b", "c"])
        self.assertEqual(first, [{"id": "a", "hub": {"label": "HUBa"}}, {"id": "b", "hub": {"label": "HUBb"}}])
        self.assertEqual([i["id"] for i in again], ["a", "c"])

    def test_changed_queue_signature_reruns_scan_and_hub_lookup(self):
        self.get("worker-3090", 1)
        self.get("worker-3090", 2)
        self.assertEqual(self.f.calls, ["worker-3090", "worker-3090"])
        self.assertEqual(self.f.hub_calls, ["a", "b", "a", "b"])

    def test_returned_rows_are_copies(self):
        rows = self.get("worker-3090", 1)
        rows[0]["hub"] = "changed"
        rows[0]["id"] = "zzz"
        self.assertEqual(self.get("worker-3090", 1)[0], {"id": "a", "hub": {"label": "HUBa"}})

    def test_a_failed_scan_is_not_cached(self):
        def boom(qdir, lane):
            raise RuntimeError("node failed")
        with self.assertRaises(RuntimeError):
            assignable_cache.assignable_items(self.q, "worker-3090", 1, boom, self.f.hub)
        self.get("worker-3090", 1)
        self.assertEqual(self.f.calls, ["worker-3090"])


class TestQueueSignature(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.q = Path(self.tmp.name) / "queue"
        for d in ("pending", "drafting/worker-3090", "approved"):
            (self.q / d).mkdir(parents=True)
        (self.q / "pending" / "t1.json").write_text(json.dumps({"id": "t1"}))
        self.env = Path(self.tmp.name) / "agent-manager.env"
        self.env.write_text("A=1\n")

    def tearDown(self):
        self.tmp.cleanup()

    def sig(self):
        return assignable_cache.queue_signature(self.q, extra_paths=(self.env,))

    def bump(self, p):
        t = time.time() + 5
        os.utime(p, (t, t))

    def test_same_queue_same_signature(self):
        self.assertEqual(self.sig(), self.sig())

    def test_new_record_changes_it(self):
        s = self.sig()
        (self.q / "pending" / "t2.json").write_text("{}")
        self.assertNotEqual(s, self.sig())

    def test_rewritten_record_changes_it(self):
        s = self.sig()
        f = self.q / "pending" / "t1.json"
        f.write_text(json.dumps({"id": "t1", "premiumPriority": True}))
        self.bump(f)
        self.assertNotEqual(s, self.sig())

    def test_record_moved_into_a_lane_folder_changes_it(self):
        s = self.sig()
        (self.q / "pending" / "t1.json").rename(self.q / "drafting" / "worker-3090" / "t1.json")
        self.assertNotEqual(s, self.sig())

    def test_env_overrides_change_it(self):
        s = self.sig()
        self.env.write_text("A=2\nB=3\n")
        self.bump(self.env)
        self.assertNotEqual(s, self.sig())

    def test_worklogs_do_not_change_it(self):
        (self.q / "worklogs").mkdir()
        s = self.sig()
        (self.q / "worklogs" / "w.json").write_text("{}")
        # the queue dir's own mtime is unchanged by a write inside worklogs
        self.assertEqual(s, self.sig())


if __name__ == "__main__":
    unittest.main()
