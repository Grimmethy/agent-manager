"""Regression tests: a failed branch-list refresh keeps the last good list (branch_projects._refresh_stale).

Seams, all object-based like test_branch_projects_scan_one_now.py:
- sys.modules['app'] and sys.modules['event_stream'] are replaced with stubs, so nothing touches git or the network.
- branch_projects._scan_bounded is replaced on the module object with a scripted sequence of (branches, error) results.
"""
import os
import sys
import types
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import branch_projects  # noqa: E402

ROOT = '/nonexistent/refresh-keeps-last-good-test-project'
PROJECT = {'label': 'proj', 'repoRoot': ROOT, 'pipelineDir': ROOT, 'active': False}
GOOD_1 = [{'branch': 'b1', 'pushedAt': ''}, {'branch': 'b2', 'pushedAt': ''}]
GOOD_2 = [{'branch': 'b3', 'pushedAt': ''}]
TIMEOUT = 'Scan timed out after 30s'


def _fake_event_stream():
    stub = types.ModuleType('event_stream')
    stub.digest = lambda branches: repr(branches)
    stub.announce = lambda *args, **kwargs: None
    return stub


class RefreshKeepsLastGoodTests(unittest.TestCase):
    def setUp(self):
        with branch_projects._lock:
            branch_projects._state['cache'].clear()
            branch_projects._state['thread'] = None
            del branch_projects._queue[:]
            branch_projects._current['root'] = None
            branch_projects._requested.clear()
            branch_projects._served.clear()
        patches = [
            mock.patch.dict(sys.modules, {'app': types.ModuleType('app'), 'event_stream': _fake_event_stream()}),
        ]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)

    def _refresh_with(self, results):
        """Run one _refresh_stale pass with _scan_bounded returning the next scripted (branches, error)."""
        with mock.patch.object(branch_projects, '_scan_bounded', side_effect=list(results)):
            branch_projects._refresh_stale([dict(PROJECT)])

    def _entry(self):
        with branch_projects._lock:
            return dict(branch_projects._state['cache'][ROOT])

    def test_failed_refresh_keeps_previous_good_list_and_records_error(self):
        self._refresh_with([(GOOD_1, None)])
        self.assertEqual(self._entry()['branches'], GOOD_1)

        self._refresh_with([([], TIMEOUT)])
        entry = self._entry()
        self.assertEqual(entry['branches'], GOOD_1)
        self.assertEqual(entry['error'], TIMEOUT)

    def test_failed_refresh_without_prior_list_stores_empty_and_error(self):
        self._refresh_with([([], TIMEOUT)])
        entry = self._entry()
        self.assertEqual(entry['branches'], [])
        self.assertEqual(entry['error'], TIMEOUT)

    def test_successful_refresh_after_failure_replaces_kept_list(self):
        self._refresh_with([(GOOD_1, None)])
        self._refresh_with([([], TIMEOUT)])
        self._refresh_with([(GOOD_2, None)])
        entry = self._entry()
        self.assertEqual(entry['branches'], GOOD_2)
        self.assertIsNone(entry['error'])


if __name__ == '__main__':
    unittest.main()
