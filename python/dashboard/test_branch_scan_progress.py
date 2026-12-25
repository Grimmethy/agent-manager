import os
import queue
import sys
import threading
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import branch_scan_progress as pm  # noqa: E402


class FakeClock:
    def __init__(self, t=100.0):
        self.t = t

    def __call__(self):
        return self.t


def _raiser():
    raise RuntimeError("clock down")


class Worker:
    """A thread that stays alive, so its thread-local binding survives between calls."""

    def __init__(self):
        self._q = queue.Queue()
        self._thread = threading.Thread(target=self._loop, daemon=True)
        self._thread.start()

    def _loop(self):
        while True:
            item = self._q.get()
            if item is None:
                return
            fn, out, ev = item
            try:
                out.append(fn())
            finally:
                ev.set()

    def run(self, fn):
        out, ev = [], threading.Event()
        self._q.put((fn, out, ev))
        ev.wait(10)
        return out[0] if out else None

    def close(self):
        self._q.put(None)
        self._thread.join(5)


class BranchScanProgressTests(unittest.TestCase):
    ROOT = "/repos/alpha"

    def setUp(self):
        with pm._lock:
            pm._active.clear()
            pm._last.clear()
            pm._last_seq.clear()
        pm._seq = 0
        self.clock = FakeClock()
        pm.set_clock(self.clock)
        self.workers = []

    def tearDown(self):
        for w in self.workers:
            w.close()
        pm.set_clock(time.time)

    def worker(self):
        w = Worker()
        self.workers.append(w)
        return w

    def test_older_build_finishing_late_keeps_newer_last(self):
        old, new = self.worker(), self.worker()
        self.clock.t = 100.0
        old.run(lambda: pm.begin(self.ROOT))
        old.run(lambda: pm.step(self.ROOT, "fetching"))
        self.clock.t = 110.0
        new.run(lambda: pm.begin(self.ROOT))
        self.clock.t = 120.0
        new.run(lambda: pm.end(self.ROOT, None))
        # newer finished; the older build is still active, so snapshot shows it
        self.assertEqual(pm.snapshot(self.ROOT)["step"], "fetching")
        self.clock.t = 150.0
        old.run(lambda: pm.end(self.ROOT, None))
        last = pm.last(self.ROOT)
        self.assertEqual(last["seconds"], 10.0)
        self.assertEqual(last["result"], "ok")

    def test_snapshot_returns_newer_active_when_older_ends(self):
        old, new = self.worker(), self.worker()
        self.clock.t = 100.0
        old.run(lambda: pm.begin(self.ROOT))
        self.clock.t = 110.0
        new.run(lambda: pm.begin(self.ROOT))
        new.run(lambda: pm.step(self.ROOT, "checking branches"))
        new.run(lambda: pm.total(self.ROOT, 4))
        new.run(lambda: pm.branch_done(self.ROOT, "feat/a", 3.5))
        old.run(lambda: pm.end(self.ROOT, "boom"))
        snap = pm.snapshot(self.ROOT)
        self.assertEqual(set(snap), set(pm._SNAPSHOT_KEYS))
        self.assertEqual(snap["step"], "checking branches")
        self.assertEqual(snap["done"], 1)
        self.assertEqual(snap["total"], 4)
        self.assertEqual(snap["startedAt"], 110.0)
        self.assertEqual(snap["slowestBranch"], "feat/a")
        self.assertEqual(pm.last(self.ROOT)["result"], "error")

    def test_thread_isolation_of_step_and_branch_done(self):
        old, new = self.worker(), self.worker()
        old.run(lambda: pm.begin(self.ROOT))
        new.run(lambda: pm.begin(self.ROOT))
        new.run(lambda: pm.step(self.ROOT, "checking branches"))
        new.run(lambda: pm.branch_done(self.ROOT, "feat/b", 2.0))
        old.run(lambda: pm.step(self.ROOT, "fetching"))
        # old's update did not touch the newer record
        snap = pm.snapshot(self.ROOT)
        self.assertEqual(snap["step"], "checking branches")
        self.assertEqual(snap["done"], 1)
        old.run(lambda: pm.end(self.ROOT, None))
        last = pm.last(self.ROOT)
        self.assertEqual(last["step"], "fetching")
        self.assertEqual(last["done"], 0)

    def test_note_memo_tally_is_per_thread_and_end_clears_it(self):
        a, b = self.worker(), self.worker()
        a.run(lambda: pm.begin(self.ROOT))
        a.run(lambda: pm.note_memo(True))
        b.run(lambda: pm.begin(self.ROOT))
        b.run(lambda: pm.note_memo(False))
        b.run(lambda: pm.note_memo(False))
        b.run(lambda: pm.note_memo(True))
        a.run(lambda: pm.end(self.ROOT, None))
        last = pm.last(self.ROOT)
        self.assertEqual((last["reused"], last["fresh"]), (1, 0))
        self.assertEqual(a.run(lambda: (pm._local.reused, pm._local.fresh)), (0, 0))
        b.run(lambda: pm.end(self.ROOT, None))
        last = pm.last(self.ROOT)
        self.assertEqual((last["reused"], last["fresh"]), (1, 2))

    def test_end_emits_exactly_one_log_line_with_required_fields(self):
        w = self.worker()
        self.clock.t = 100.0
        w.run(lambda: pm.begin(self.ROOT))
        w.run(lambda: pm.step(self.ROOT, "checking branches"))
        w.run(lambda: pm.total(self.ROOT, 3))
        w.run(lambda: pm.branch_done(self.ROOT, "a", 1.0))
        w.run(lambda: pm.branch_done(self.ROOT, "b", 4.5))
        w.run(lambda: pm.note_memo(True))
        w.run(lambda: pm.note_memo(False))
        self.clock.t = 107.0
        with self.assertLogs(pm.logger, level="INFO") as cm:
            w.run(lambda: pm.end(self.ROOT, None))
        self.assertEqual(len(cm.records), 1)
        msg = cm.records[0].getMessage()
        for piece in ("alpha", "ok", "7.00s", "2 of 3", "b (4.5s)", "reused 1", "fresh 1"):
            self.assertIn(piece, msg)

    def test_clock_failure_returns_none_and_logs_once_per_call(self):
        w = self.worker()
        pm.set_clock(_raiser)
        with self.assertLogs(pm.logger, level="WARNING") as cm:
            self.assertIsNone(w.run(lambda: pm.begin(self.ROOT)))
        self.assertEqual(len(cm.records), 1)

        pm.set_clock(self.clock)
        w.run(lambda: pm.begin(self.ROOT))
        pm.set_clock(_raiser)
        with self.assertLogs(pm.logger, level="WARNING") as cm:
            self.assertIsNone(w.run(lambda: pm.branch_done(self.ROOT, "x", 1.0)))
        self.assertEqual(len(cm.records), 1)
        with self.assertLogs(pm.logger, level="WARNING") as cm:
            self.assertIsNone(w.run(lambda: pm.end(self.ROOT, None)))
        self.assertEqual(len(cm.records), 1)


if __name__ == "__main__":
    unittest.main()
