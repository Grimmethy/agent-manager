"""Tests for _wait_for_apply_lock: it must block until another process releases apply-task.lock.

Uses a temp directory only and a child process that holds the flock, so nothing touches the
real ~/.local/state lock directory."""
import os
import subprocess
import sys
import tempfile
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from app_source_plugin_helpers import _release_apply_lock, _wait_for_apply_lock  # noqa: E402

_HOLDER = (
    "import fcntl, sys, time\n"
    "fd = open(sys.argv[1], 'w')\n"
    "fcntl.flock(fd, fcntl.LOCK_EX)\n"
    "print('locked', flush=True)\n"
    "time.sleep(float(sys.argv[2]))\n"
)


class WaitForApplyLockTests(unittest.TestCase):
    def test_returns_promptly_when_lock_is_free(self):
        with tempfile.TemporaryDirectory() as d:
            start = time.monotonic()
            fd = _wait_for_apply_lock(d)
            try:
                self.assertLess(time.monotonic() - start, 2.0)
                self.assertTrue(os.path.exists(os.path.join(d, "apply-task.lock")))
            finally:
                _release_apply_lock(fd)

    def test_blocks_until_other_process_releases(self):
        with tempfile.TemporaryDirectory() as d:
            hold_for = 1.5
            lock_path = os.path.join(d, "apply-task.lock")
            holder = subprocess.Popen(
                [sys.executable, "-c", _HOLDER, lock_path, str(hold_for)],
                stdout=subprocess.PIPE, text=True,
            )
            try:
                # Wait until the child actually holds the lock before timing the waiter.
                self.assertEqual(holder.stdout.readline().strip(), "locked")
                start = time.monotonic()
                fd = _wait_for_apply_lock(d)
                waited = time.monotonic() - start
                try:
                    # The waiter must not return before the holder released the lock.
                    self.assertGreaterEqual(waited, hold_for - 0.5)
                finally:
                    _release_apply_lock(fd)
            finally:
                holder.stdout.close()
                holder.wait(timeout=10)


if __name__ == "__main__":
    unittest.main()
