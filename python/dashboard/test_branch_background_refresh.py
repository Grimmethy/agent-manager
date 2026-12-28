"""Unit tests for the branch-list background refresh thread target (app._refresh_branch_list_in_background).

A failure in the recompute must be logged as a non-fatal refresh failure, keep the last good list, and always clear the single-flight flag.
"""
import contextlib
import io
import os
import subprocess
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import app  # noqa: E402


class BackgroundRefreshFailureTests(unittest.TestCase):
    def setUp(self):
        self._orig_uncached = app._list_unmerged_branches_uncached
        self._orig_store = app._store_branch_list
        self.old_list = [{"branch": "agent/old"}]
        with app._branch_cache_lock:
            app._branch_cache["branches"] = self.old_list
            app._branch_fetch_state["refreshing"] = True

    def tearDown(self):
        app._list_unmerged_branches_uncached = self._orig_uncached
        app._store_branch_list = self._orig_store
        with app._branch_cache_lock:
            app._branch_fetch_state["refreshing"] = False

    def _run_with_error(self, exc):
        def boom(**_kwargs):
            raise exc
        app._list_unmerged_branches_uncached = boom
        buf = io.StringIO()
        with contextlib.redirect_stderr(buf):
            app._refresh_branch_list_in_background()
        return buf.getvalue()

    def test_unexpected_exception_is_logged_not_raised(self):
        err = self._run_with_error(KeyError("missing"))
        self.assertIn("[branches] background refresh failed (non-fatal)", err)
        self.assertIn("KeyError", err)

    def test_unexpected_exception_clears_flag_and_keeps_old_list(self):
        self._run_with_error(ValueError("bad"))
        with app._branch_cache_lock:
            self.assertFalse(app._branch_fetch_state["refreshing"])
            self.assertIs(app._branch_cache["branches"], self.old_list)

    def test_narrow_exception_keeps_its_message(self):
        err = self._run_with_error(RuntimeError("git broke"))
        self.assertIn("[branches] background refresh failed (non-fatal): git broke", err)
        with app._branch_cache_lock:
            self.assertFalse(app._branch_fetch_state["refreshing"])

    def test_subprocess_error_keeps_its_message(self):
        err = self._run_with_error(subprocess.SubprocessError("sp"))
        self.assertIn("[branches] background refresh failed (non-fatal): sp", err)

    def test_oserror_keeps_its_message(self):
        err = self._run_with_error(OSError("io"))
        self.assertIn("[branches] background refresh failed (non-fatal): io", err)


if __name__ == "__main__":
    unittest.main()
