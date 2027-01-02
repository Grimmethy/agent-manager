"""Unit tests for the branch-list background refresh thread target (app._refresh_branch_list_in_background).

A failure in the recompute must be logged as a non-fatal refresh failure, keep the last good list, and always clear the single-flight flag.
A success must store the fresh list (by identity) and clear the flag without writing to stderr.
"""
import contextlib
import io
import os
import subprocess
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import app  # noqa: E402


def _snapshot_cache():
    with app._branch_cache_lock:
        return dict(app._branch_cache), dict(app._branch_fetch_state)


def _restore_cache(snap):
    cache, fetch = snap
    with app._branch_cache_lock:
        app._branch_cache.clear()
        app._branch_cache.update(cache)
        app._branch_fetch_state.clear()
        app._branch_fetch_state.update(fetch)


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

    def test_store_not_called_when_recompute_raises(self):
        store_calls = []
        app._store_branch_list = lambda branches: store_calls.append(branches)
        self._run_with_error(ValueError("bad"))
        self.assertEqual(store_calls, [])

    def test_narrow_exceptions_keep_old_list_and_clear_flag(self):
        for exc in (RuntimeError("r"), subprocess.SubprocessError("s"), OSError("o")):
            with self.subTest(exc=type(exc).__name__):
                with app._branch_cache_lock:
                    app._branch_fetch_state["refreshing"] = True
                self._run_with_error(exc)
                with app._branch_cache_lock:
                    self.assertFalse(app._branch_fetch_state["refreshing"])
                    self.assertIs(app._branch_cache["branches"], self.old_list)

    def test_keyboard_interrupt_propagates_and_clears_flag(self):
        def boom(**_kwargs):
            raise KeyboardInterrupt()
        app._list_unmerged_branches_uncached = boom
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(KeyboardInterrupt):
                app._refresh_branch_list_in_background()
        with app._branch_cache_lock:
            self.assertFalse(app._branch_fetch_state["refreshing"])
            self.assertIs(app._branch_cache["branches"], self.old_list)


class BackgroundRefreshSuccessTests(unittest.TestCase):
    def setUp(self):
        self._orig_uncached = app._list_unmerged_branches_uncached
        self._orig_store = app._store_branch_list
        self._snap = _snapshot_cache()
        self.addCleanup(_restore_cache, self._snap)
        self.addCleanup(setattr, app, "_list_unmerged_branches_uncached", self._orig_uncached)
        self.addCleanup(setattr, app, "_store_branch_list", self._orig_store)
        self.old_list = [{"branch": "agent/old"}]
        self.fresh = [{"branch": "agent/fresh"}]
        with app._branch_cache_lock:
            app._branch_cache["branches"] = self.old_list
            app._branch_fetch_state["refreshing"] = True

    def test_success_stores_fresh_list_by_identity(self):
        app._list_unmerged_branches_uncached = lambda **_kwargs: self.fresh
        buf = io.StringIO()
        with mock.patch.object(app, "_apply_parked_verdicts_to"), \
                mock.patch.object(app.event_stream, "announce"), \
                contextlib.redirect_stderr(buf):
            app._refresh_branch_list_in_background()
        with app._branch_cache_lock:
            self.assertIs(app._branch_cache["branches"], self.fresh)
            self.assertFalse(app._branch_fetch_state["refreshing"])
        self.assertEqual(buf.getvalue(), "")

    def test_success_calls_store_once_with_fresh_list(self):
        store_calls = []
        app._store_branch_list = lambda branches: store_calls.append(branches)
        app._list_unmerged_branches_uncached = lambda **_kwargs: self.fresh
        with contextlib.redirect_stderr(io.StringIO()):
            app._refresh_branch_list_in_background()
        self.assertEqual(len(store_calls), 1)
        self.assertIs(store_calls[0], self.fresh)
        with app._branch_cache_lock:
            self.assertFalse(app._branch_fetch_state["refreshing"])


if __name__ == "__main__":
    unittest.main()
