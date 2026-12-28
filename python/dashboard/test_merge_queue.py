"""Tests for merge_queue: a FIFO worker that runs merge jobs under apply-task.lock.

Uses a temp directory only (AGENT_MANAGER_LOCK_DIR), so the real lock directory is never touched."""
import fcntl
import os
import shutil
import sys
import tempfile
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import merge_queue  # noqa: E402


class MergeQueueTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.mkdtemp()
        self._prev = os.environ.get("AGENT_MANAGER_LOCK_DIR")
        os.environ["AGENT_MANAGER_LOCK_DIR"] = self._tmp
        self.lock_path = os.path.join(self._tmp, "apply-task.lock")

    def tearDown(self):
        if self._prev is None:
            os.environ.pop("AGENT_MANAGER_LOCK_DIR", None)
        else:
            os.environ["AGENT_MANAGER_LOCK_DIR"] = self._prev
        shutil.rmtree(self._tmp, ignore_errors=True)

    def _wait_until(self, predicate, timeout=5.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if predicate():
                return True
            time.sleep(0.02)
        return False

    def _wait_status(self, merge_id, status):
        ok = self._wait_until(
            lambda: (merge_queue.get_status(merge_id) or {}).get("status") == status)
        self.assertTrue(ok, f"never reached {status}: {merge_queue.get_status(merge_id)}")
        return merge_queue.get_status(merge_id)

    def _lock_free(self):
        fd = open(self.lock_path, "w")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(fd, fcntl.LOCK_UN)
            return True
        except BlockingIOError:
            return False
        finally:
            fd.close()

    def test_free_lock_runs_job_to_done(self):
        merge_id = merge_queue.enqueue(lambda: {"ok": True})
        rec = self._wait_status(merge_id, "done")
        self.assertEqual(rec["result"], {"ok": True})
        self.assertNotIn("waiting_since", rec)

    def test_held_lock_shows_waiting_then_done(self):
        holder = open(self.lock_path, "w")
        fcntl.flock(holder, fcntl.LOCK_EX)
        try:
            merge_id = merge_queue.enqueue(lambda: {"ok": 1})
            rec = self._wait_status(merge_id, "waiting-for-apply")
            self.assertIn("waiting_since", rec)
            fcntl.flock(holder, fcntl.LOCK_UN)
            holder.close()
            holder = None
            rec = self._wait_status(merge_id, "done")
            self.assertNotIn("waiting_since", rec)
        finally:
            if holder is not None:
                holder.close()

    def test_raising_job_fails_and_frees_lock(self):
        def boom():
            raise RuntimeError("boom")
        merge_id = merge_queue.enqueue(boom)
        rec = self._wait_status(merge_id, "failed")
        self.assertIn("boom", rec["error"])
        self.assertTrue(self._wait_until(self._lock_free))

    def test_next_job_runs_after_a_failure(self):
        def boom():
            raise RuntimeError("boom")
        failed_id = merge_queue.enqueue(boom)
        self._wait_status(failed_id, "failed")
        next_id = merge_queue.enqueue(lambda: {"after": "failure"})
        rec = self._wait_status(next_id, "done")
        self.assertEqual(rec["result"], {"after": "failure"})


if __name__ == "__main__":
    unittest.main()
