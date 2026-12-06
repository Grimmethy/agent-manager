# Regression tests: scan_one_now must return a scan that started after its request.
# Run: python3 -m unittest discover -s python/dashboard -p 'test_scan_one_now_fresh.py' -v

import os
import sys
import threading
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import branch_projects as bp  # noqa: E402

ROOT = '/fake/repo-a'
PROJECTS = [{'label': 'repo-a', 'repoRoot': ROOT, 'pipelineDir': '/fake/repo-a/pipeline', 'active': False}]
OLD = [{'branch': 'agent/old', 'pushedAt': '2026-01-01T00:00:00Z'}]
NEW = [{'branch': 'agent/new', 'pushedAt': '2026-02-01T00:00:00Z'}]


class FakeScanner(object):
    # Stands in for branch_projects._scan_bounded. Returns the branch list as it was when the scan STARTED.
    def __init__(self):
        self.branches = list(OLD)
        self.gate = None   # an Event: when set, a scan blocks until it is set
        self.hang = False  # when True, a scan never returns until `never` is set
        self.started = threading.Event()
        self.never = threading.Event()

    def __call__(self, repo_root, pipeline_dir):
        captured = list(self.branches)
        self.started.set()
        if self.hang:
            self.never.wait(10)
            return [], None
        if self.gate is not None:
            self.gate.wait(10)
        return captured, None


class ScanOneNowFreshTest(unittest.TestCase):
    def setUp(self):
        self._reset_state()
        self.scanner = FakeScanner()
        for patcher in (
            mock.patch.object(bp, 'registered_projects', lambda active_root: [dict(p) for p in PROJECTS]),
            mock.patch.object(bp, '_scan_bounded', self.scanner),
            mock.patch('event_stream.announce'),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.addCleanup(self._release_worker)

    def _reset_state(self):
        with bp._lock:
            bp._state['cache'].clear()
            bp._state['thread'] = None
            bp._queue[:] = []
            bp._current['root'] = None
            getattr(bp, '_request_seq', {}).clear()

    def _release_worker(self):
        self.scanner.hang = False
        if self.scanner.gate is not None:
            self.scanner.gate.set()
        self.scanner.never.set()
        t = bp._state['thread']
        if t is not None:
            t.join(10)
        self._reset_state()

    def test_cached_project_returns_list_after_its_source_changed(self):
        first, err = bp.scan_one_now(ROOT)
        self.assertIsNone(err)
        self.assertEqual(first['branches'], OLD)

        self.scanner.branches = list(NEW)
        entry, err = bp.scan_one_now(ROOT)
        self.assertIsNone(err)
        self.assertEqual(entry['branches'], NEW)
        self.assertIn('scanned_seq', entry)

    def test_scan_in_flight_is_waited_on_until_a_newer_scan_completes(self):
        self.scanner.gate = threading.Event()
        bp.request_refresh(ROOT)  # scan 1 starts and blocks on the gate, having read OLD
        self.assertTrue(self.scanner.started.wait(5))
        self.scanner.branches = list(NEW)

        out = {}

        def ask():
            out['result'] = bp.scan_one_now(ROOT)

        asker = threading.Thread(target=ask, daemon=True)
        asker.start()
        self.scanner.gate.set()  # scan 1 finishes with OLD; the request must still wait for a scan that started after it
        asker.join(10)
        self.assertFalse(asker.is_alive())
        entry, err = out['result']
        self.assertIsNone(err)
        self.assertEqual(entry['branches'], NEW)
        self.assertIn('scanned_seq', entry)

    def test_worker_that_never_completes_returns_timeout_error(self):
        first, err = bp.scan_one_now(ROOT)
        self.assertIsNone(err)
        stale_stamp = first['scanned_seq']

        self.scanner.hang = True
        with mock.patch.object(bp, 'BRANCH_SCAN_TIMEOUT_S', 0.2):
            entry, err = bp.scan_one_now(ROOT)
        self.assertEqual(err, 'Scan timed out waiting in queue')
        self.assertEqual(entry['scanned_seq'], stale_stamp)
        self.assertLess(entry['scanned_seq'], bp._request_seq[ROOT])
        self.assertEqual(entry['branches'], OLD)


if __name__ == '__main__':
    unittest.main()
