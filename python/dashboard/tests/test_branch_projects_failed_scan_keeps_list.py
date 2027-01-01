"""Regression: a failed or timed-out branch scan keeps the project's last good branch list.

_refresh_stale must not overwrite the stored list with [] when _scan_bounded reports an error,
and the failure must still be reported through failed_project_labels().

_scan_bounded is stubbed, so no git fetch runs.

Run: python3 -I -m unittest python/dashboard/tests/test_branch_projects_failed_scan_keeps_list.py
"""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

# Add the dashboard dir to sys.path (python -I ignores PYTHONPATH and the cwd).
sys.path.insert(0, str(Path(__file__).parent.parent))

import app  # noqa: E402
import branch_projects  # noqa: E402

GOOD_LIST = [{"branch": "agent/keep-me", "title": "Keep me"}]


class TestFailedScanKeepsList(unittest.TestCase):
    LABEL = "tmp-scan-failure-project"

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = os.path.realpath(tmp.name)
        self.pipeline = os.path.join(self.root, "pipeline")
        os.makedirs(self.pipeline)
        os.makedirs(os.path.join(self.root, ".git"))  # registered_projects() only keeps real repo roots
        self.project = {"label": self.LABEL, "repoRoot": self.root, "pipelineDir": self.pipeline}
        patcher = mock.patch.object(app, "read_project_registry", return_value=[self.project])
        patcher.start()
        self.addCleanup(patcher.stop)

        saved_cache = dict(branch_projects._state["cache"])

        def restore():
            with branch_projects._lock:
                branch_projects._state["cache"].clear()
                branch_projects._state["cache"].update(saved_cache)
        self.addCleanup(restore)

    def _stored(self):
        with branch_projects._lock:
            return (branch_projects._state["cache"].get(self.root) or {}).get("branches")

    def test_failed_scan_keeps_previous_list_and_stays_reported(self):
        with mock.patch.object(branch_projects, "_scan_bounded", return_value=(GOOD_LIST, None)):
            branch_projects._refresh_stale([self.project])
        self.assertEqual(self._stored(), GOOD_LIST)

        with mock.patch.object(branch_projects, "_scan_bounded",
                               return_value=([], "RuntimeError: fetch failed")):
            branch_projects._refresh_stale([self.project])

        self.assertEqual(self._stored(), GOOD_LIST)
        self.assertIn(self.LABEL, branch_projects.failed_project_labels())

    def test_timed_out_scan_keeps_previous_list_and_stays_reported(self):
        with mock.patch.object(branch_projects, "_scan_bounded", return_value=(GOOD_LIST, None)):
            branch_projects._refresh_stale([self.project])

        with mock.patch.object(branch_projects, "_scan_bounded",
                               return_value=([], "Scan timed out after 1s")):
            branch_projects._refresh_stale([self.project])

        self.assertEqual(self._stored(), GOOD_LIST)
        self.assertIn(self.LABEL, branch_projects.failed_project_labels())

    def test_failed_scan_without_previous_entry_lists_nothing_and_records_error(self):
        with branch_projects._lock:
            branch_projects._state["cache"].pop(self.root, None)

        with mock.patch.object(branch_projects, "_scan_bounded",
                               return_value=([], "RuntimeError: fetch failed")):
            branch_projects._refresh_stale([self.project])

        with branch_projects._lock:
            entry = branch_projects._state["cache"].get(self.root) or {}
        self.assertEqual(entry.get("branches"), [])
        self.assertEqual(entry.get("error"), "RuntimeError: fetch failed")


if __name__ == "__main__":
    unittest.main()
