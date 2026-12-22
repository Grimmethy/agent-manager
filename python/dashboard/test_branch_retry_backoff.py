"""Retry backoff for a failed other-project branch refresh (branch_projects._refresh_stale).

Run from python/dashboard: .venv/bin/python -m unittest test_branch_retry_backoff -v
Nothing touches git or the network: the scanner, threading.Timer and the event stream are patched.
"""
import sys
import tempfile
import time
import types
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402
import branch_projects  # noqa: E402


def row(branch):
    return {'branch': branch, 'pushedAt': '2026-10-01T00:00:00-06:00', 'headSha': 'sha-' + branch}


def _fake_event_stream():
    stub = types.ModuleType('event_stream')
    stub.digest = lambda branches: repr(branches)
    stub.announce = lambda *args, **kwargs: None
    return stub


class RetryBackoffTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        repo = self.tmp / 'beta'
        (repo / '.git').mkdir(parents=True)
        self.root = str(repo.resolve())
        self.project = {'label': 'beta', 'repoRoot': self.root, 'pipelineDir': self.root, 'active': False}
        with branch_projects._lock:
            self._saved_state = dict(branch_projects._state)
            branch_projects._state.update({'cache': {}, 'thread': None})
            branch_projects._queue[:] = []
            branch_projects._current['root'] = None
            branch_projects._retry.clear()
        self._saved_seeded = branch_projects._seeded
        branch_projects._seeded = True  # skip the persisted-cache seed; these tests never touch disk
        self.scan = mock.Mock(return_value=[])
        self.timer_cls = mock.MagicMock(name='Timer')
        patches = [
            mock.patch.object(app, '_list_unmerged_branches_uncached', self.scan),
            mock.patch.object(branch_projects, 'registered_projects', lambda active_root: [self.project]),
            mock.patch.object(branch_projects.threading, 'Timer', self.timer_cls),
            mock.patch.dict(sys.modules, {'event_stream': _fake_event_stream()}),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(self._restore)

    def _restore(self):
        with branch_projects._lock:
            for info in branch_projects._retry.values():
                info['timer'].cancel()
            branch_projects._retry.clear()
            branch_projects._state.clear()
            branch_projects._state.update(self._saved_state)
        branch_projects._seeded = self._saved_seeded

    def _wait(self):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            with branch_projects._lock:
                if branch_projects._state['thread'] is None:
                    return
            time.sleep(0.01)
        self.fail('refresh did not finish')

    def _refresh(self):
        branch_projects.request_refresh(self.root)
        self._wait()

    def _entry(self):
        with branch_projects._lock:
            return dict(branch_projects._state['cache'][self.root])

    def _delays(self):
        return [call[0][0] for call in self.timer_cls.call_args_list]

    def test_failed_refresh_keeps_previous_list_and_leaves_stamp_unchanged(self):
        self.scan.return_value = [row('agent/b1')]
        self._refresh()
        good = self._entry()
        self.scan.side_effect = RuntimeError('fetch failed')
        self._refresh()
        failed = self._entry()
        self.assertEqual(failed['branches'], [row('agent/b1')])
        self.assertIn('fetch failed', failed['error'])
        self.assertEqual(failed['at'], good['at'])

        result, pending = branch_projects.other_project_branches(self.root)
        self.assertEqual(pending, [])
        self.assertEqual([branches for _, branches in result], [[row('agent/b1')]])

    def test_failed_root_is_not_rescanned_while_its_retry_is_pending(self):
        self.scan.side_effect = RuntimeError('fetch failed')
        self._refresh()
        self.assertEqual(self.scan.call_count, 1)
        branch_projects.other_project_branches(self.root)
        self.assertEqual(self.scan.call_count, 1, 'the backoff, not the TTL, decides when a failed root is due again')

    def test_retry_timer_requeues_the_root_when_it_fires(self):
        self.scan.side_effect = RuntimeError('down')
        self._refresh()
        call = self.timer_cls.call_args
        fn, args = call[0][1], call[1]['args']
        self.scan.side_effect = None
        self.scan.return_value = [row('agent/b2')]
        fn(*args)
        self._wait()
        self.assertIsNone(self._entry()['error'])
        self.assertEqual(self._entry()['branches'], [row('agent/b2')])

    def test_retry_delay_starts_at_60_doubles_then_caps_at_ttl(self):
        self.scan.side_effect = RuntimeError('down')
        with mock.patch.object(branch_projects, '_ttl_seconds', return_value=150.0):
            for _ in range(4):
                self._refresh()
        self.assertEqual(self._delays(), [60, 120, 150.0, 150.0])

    def test_success_after_failures_resets_the_delay_to_60s(self):
        self.scan.side_effect = RuntimeError('down')
        self._refresh()
        self._refresh()
        self.assertEqual(self._delays(), [60, 120])
        self.scan.side_effect = None
        self.scan.return_value = [row('agent/b1')]
        self._refresh()
        self.assertIsNone(self._entry()['error'])
        self.assertTrue(self.timer_cls.return_value.cancel.called)
        self.scan.side_effect = RuntimeError('down again')
        self._refresh()
        self.assertEqual(self._delays(), [60, 120, 60])


if __name__ == '__main__':
    unittest.main()
