"""Regression tests for branch_projects.scan_one_now (fresh rows, bounded wait).

Seams, all object-based (no string mock targets, so nothing resolves `app` through pkgutil):
- sys.modules['app'] is replaced with a stub module whose _list_unmerged_branches_uncached is the fake scanner.
  The real _scan_bounded runs unchanged and imports that stub.
- branch_projects.registered_projects is replaced on the module object, because the real one imports app.
- sys.modules['event_stream'] is replaced with a no-op stub used by the refresh worker.
"""
import os
import sys
import threading
import time
import types
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import branch_projects  # noqa: E402

ROOT = '/nonexistent/scan-one-now-test-project'


def _fake_event_stream():
    stub = types.ModuleType('event_stream')
    stub.digest = lambda branches: repr(branches)
    stub.announce = lambda *args, **kwargs: None
    return stub


class ScanOneNowTests(unittest.TestCase):
    def setUp(self):
        with branch_projects._lock:
            branch_projects._state['cache'].clear()
            branch_projects._state['thread'] = None
            del branch_projects._queue[:]
            branch_projects._current['root'] = None
            branch_projects._requested.clear()
            branch_projects._served.clear()
        self.fake_app = types.ModuleType('app')
        project = {'label': 'proj', 'repoRoot': ROOT, 'pipelineDir': ROOT, 'active': False}
        patches = [
            mock.patch.dict(sys.modules, {'app': self.fake_app, 'event_stream': _fake_event_stream()}),
            mock.patch.object(branch_projects, 'registered_projects', lambda active_root: [project]),
        ]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)

    def tearDown(self):
        # Let the refresh worker drain before the next test resets shared state.
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            with branch_projects._lock:
                if branch_projects._state['thread'] is None:
                    return
            time.sleep(0.02)

    def _set_branches(self, count):
        self.fake_app._list_unmerged_branches_uncached = (
            lambda **kwargs: [{'branch': 'b%d' % i, 'pushedAt': ''} for i in range(count)])

    def test_second_call_returns_fresh_rows_not_cached_ones(self):
        self._set_branches(3)
        entry, err = branch_projects.scan_one_now(ROOT)
        self.assertIsNone(err)
        self.assertEqual(len(entry['branches']), 3)

        self._set_branches(5)
        entry, err = branch_projects.scan_one_now(ROOT)
        self.assertIsNone(err)
        self.assertEqual(len(entry['branches']), 5)

    def test_scan_over_timeout_returns_within_limit_with_error(self):
        release = threading.Event()
        self.fake_app._list_unmerged_branches_uncached = (
            lambda **kwargs: (release.wait(10), [])[1])
        limit = 0.2
        try:
            with mock.patch.object(branch_projects, 'BRANCH_SCAN_TIMEOUT_S', limit):
                started = time.monotonic()
                entry, err = branch_projects.scan_one_now(ROOT)
                elapsed = time.monotonic() - started
        finally:
            release.set()
        self.assertTrue(err)
        self.assertIn('timed out', err)
        self.assertLess(elapsed, limit + 1.0)
        self.assertIn('branches', entry)
        self.assertIn('error', entry)


    # 2026-12-23: a scan past its timeout still finishes; its list was thrown away and every verdict of that project waited for a scan that made it in time.
    def _wait(self, check):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and not check():
            time.sleep(0.01)
        return check()

    def _entry(self):
        with branch_projects._lock:
            return dict(branch_projects._state['cache'].get(ROOT) or {})

    def _slow_scan(self, outcome):
        gate = threading.Event()

        def scan(**kwargs):
            gate.wait(5)
            return outcome()
        self.fake_app._list_unmerged_branches_uncached = scan
        return gate

    def test_a_scan_that_finishes_after_its_timeout_replaces_the_error_with_its_list(self):
        gate = self._slow_scan(lambda: [{'branch': 'late', 'pushedAt': ''}])
        with mock.patch.object(branch_projects, 'BRANCH_SCAN_TIMEOUT_S', 0.05):
            branch_projects.scan_one_now(ROOT)
            self.assertTrue(self._wait(lambda: 'timed out' in str(self._entry().get('error'))))
            started = self._entry()['startedAt']
            gate.set()
            self.assertTrue(self._wait(lambda: self._entry().get('error') is None))
        self.assertEqual([b['branch'] for b in self._entry()['branches']], ['late'])
        self.assertEqual(self._entry()['at'], started)

    def test_a_timed_out_or_failed_scan_keeps_the_previous_list_beside_its_error(self):
        self._set_branches(2)
        branch_projects.scan_one_now(ROOT)
        self.assertEqual(len(self._entry()['branches']), 2)

        def boom():
            raise RuntimeError('no origin')
        gate = self._slow_scan(boom)
        with mock.patch.object(branch_projects, 'BRANCH_SCAN_TIMEOUT_S', 0.05):
            branch_projects.scan_one_now(ROOT)
            self.assertTrue(self._wait(lambda: 'timed out' in str(self._entry().get('error'))))
            self.assertEqual(len(self._entry()['branches']), 2)
            gate.set()
            time.sleep(0.1)
        self.assertIn('timed out', self._entry()['error'])
        self.assertEqual(len(self._entry()['branches']), 2)

    def test_a_late_result_never_replaces_the_list_of_a_newer_scan(self):
        project = {'label': 'proj', 'repoRoot': ROOT, 'pipelineDir': ROOT, 'active': False}
        self._set_branches(3)
        branch_projects.scan_one_now(ROOT)
        newer = self._entry()
        branch_projects._store_late_scan(project, newer['startedAt'] - 1, [{'branch': 'old', 'pushedAt': ''}], None)
        self.assertEqual(self._entry(), newer)

    def test_a_late_result_stored_before_the_timeout_entry_is_not_overwritten_by_it(self):
        def bounded(root, pipeline_dir, on_late=None):
            on_late([{'branch': 'late', 'pushedAt': ''}], None)
            return [], 'Scan timed out after 30s'
        with mock.patch.object(branch_projects, '_scan_bounded', bounded):
            branch_projects.scan_one_now(ROOT)
        self.assertIsNone(self._entry()['error'])
        self.assertEqual([b['branch'] for b in self._entry()['branches']], ['late'])

if __name__ == '__main__':
    unittest.main()
