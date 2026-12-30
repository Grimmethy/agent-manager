"""Tests for _find_task_record_anywhere: live-over-archive precedence, the conflict error,
unknown ids, and the optional `queue` restriction. Uses temp folders only.

Run: .venv/bin/python -m unittest python.dashboard.test_find_task_record_anywhere
"""
import json
import os
import pathlib
import shutil
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from app import _find_task_record_anywhere, TaskLookupConflict, QUEUE_STATES  # noqa: E402


class FindTaskRecordAnywhereTests(unittest.TestCase):
    def setUp(self):
        self.qdir = pathlib.Path(tempfile.mkdtemp(prefix="find-task-record-"))
        self.addCleanup(shutil.rmtree, self.qdir, True)

    def _put(self, rel, data):
        p = self.qdir / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(data), encoding="utf-8")

    def test_adhoc_active_record_is_returned(self):
        self._put("adhoc/T-adhoc-1.json", {"id": "T-adhoc-1"})
        data, state = _find_task_record_anywhere(self.qdir, "T-adhoc-1")
        self.assertEqual(state, "adhoc")
        self.assertEqual(data["id"], "T-adhoc-1")

    def test_live_adhoc_wins_over_stale_archive_copy_without_raising(self):
        self._put("adhoc/T-shared.json", {"id": "T-shared", "live": True})
        self._put("done/_archived_no_action/T-shared.json", {"id": "T-shared", "live": False})
        data, state = _find_task_record_anywhere(self.qdir, "T-shared")
        self.assertEqual(state, "adhoc")
        self.assertTrue(data["live"])

    def test_same_id_in_two_active_states_raises_conflict(self):
        self._put("pending/T-dup.json", {"id": "T-dup"})
        self._put("adhoc/T-dup.json", {"id": "T-dup"})
        with self.assertRaises(TaskLookupConflict):
            _find_task_record_anywhere(self.qdir, "T-dup")

    def test_unknown_id_returns_none(self):
        self.assertEqual(_find_task_record_anywhere(self.qdir, "T-nope"), (None, None))

    def test_queue_adhoc_returns_record_only_in_adhoc(self):
        self._put("adhoc/T-only-adhoc.json", {"id": "T-only-adhoc"})
        data, state = _find_task_record_anywhere(self.qdir, "T-only-adhoc", queue="adhoc")
        self.assertEqual(state, "adhoc")
        self.assertEqual(data["id"], "T-only-adhoc")

    def test_queue_adhoc_returns_none_for_record_only_in_other_state(self):
        self._put("pending/T-only-pending.json", {"id": "T-only-pending"})
        self.assertEqual(
            _find_task_record_anywhere(self.qdir, "T-only-pending", queue="adhoc"),
            (None, None),
        )

    def test_queue_value_outside_queue_states_raises_value_error(self):
        self.assertNotIn("not-a-state", QUEUE_STATES)
        with self.assertRaises(ValueError):
            _find_task_record_anywhere(self.qdir, "T-any", queue="not-a-state")


if __name__ == "__main__":
    unittest.main()
