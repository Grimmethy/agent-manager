"""Tests for the unlisted-branch fetch-and-retry in POST /api/git/branches/<branch>/verdict.

_run_git is mocked throughout, so no git runs and there are no network calls. The app,
main_push_gate and branch_projects modules are stubbed in sys.modules so the blueprint can be
imported without the full dashboard. Unittest-style, so both pytest and python3 -m unittest run it.
"""
import importlib.util
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

from flask import Flask

DASHBOARD = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(DASHBOARD))

import branch_verdicts as bv  # noqa: E402,F401  (imported up front so it survives the sys.modules patch)
import branch_verdicts_pending as bvp  # noqa: E402

BRANCH = 'agent/remote-only'
URL = '/api/git/branches/' + BRANCH + '/verdict'
BODY = {'verdict': 'merge', 'reasons': [], 'source': 'manual'}
SHA = 'abc123'


class TestUnlistedBranchFetch(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = Path(tmp.name)
        self.qdir = str(self.repo / 'queue')
        Path(self.qdir).mkdir()
        self.fetched = False
        self.fetch_ok = True
        self.run_git = mock.Mock(side_effect=self._fake_git)

        app_stub = types.ModuleType('app')
        app_stub._run_git = self.run_git
        app_stub._invalidate_branch_cache = mock.Mock()
        app_stub.get_active_repo_root = lambda: self.repo
        app_stub.get_hub_data_provider = mock.Mock()
        app_stub.list_unmerged_branches = lambda force=False: []
        app_stub.queue_dir = lambda: self.qdir
        gate = types.ModuleType('main_push_gate')
        gate.attach = lambda bp: bp
        projects = mock.MagicMock()
        projects.resolve_scope.return_value = None
        patcher = mock.patch.dict(sys.modules, {'app': app_stub, 'main_push_gate': gate, 'branch_projects': projects})
        patcher.start()
        self.addCleanup(patcher.stop)

        spec = importlib.util.spec_from_file_location('branch_verdicts_route_under_test', DASHBOARD / 'routes' / 'branch_verdicts.py')
        route = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(route)
        flask_app = Flask(__name__)
        flask_app.register_blueprint(route.branch_verdicts_bp)
        self.client = flask_app.test_client()

    def _fake_git(self, args, cwd, timeout=30):
        if args[:2] == ['rev-parse', '--verify']:
            if self.fetched:
                return SHA + '\n'
            raise RuntimeError('git rev-parse --verify failed: unknown revision')
        if args[:1] == ['fetch']:
            if not self.fetch_ok:
                raise RuntimeError('git fetch origin failed: could not find remote ref')
            self.fetched = True
            return ''
        if args == ['rev-parse', 'origin/' + BRANCH]:
            return SHA + '\n'
        raise AssertionError('unexpected git call: %r' % (args,))

    def _git_calls(self, prefix):
        return [c.args[0] for c in self.run_git.call_args_list if c.args[0][:len(prefix)] == prefix]

    def test_fetch_success_parks_pending_verdict(self):
        self.fetch_ok = True
        with mock.patch.object(bvp, 'store_pending_verdict') as store:
            resp = self.client.post(URL, json=BODY)
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertTrue(data['pending'])
        self.assertTrue(data['succeeded'])
        store.assert_called_once()
        self.assertEqual(store.call_args.args[1], BRANCH)
        self.assertEqual(self._git_calls(['fetch']), [['fetch', 'origin', BRANCH]])
        self.assertEqual(len(self._git_calls(['rev-parse', '--verify'])), 2)

    def test_branch_missing_on_remote_returns_distinct_404(self):
        self.fetch_ok = False
        with mock.patch.object(bvp, 'store_pending_verdict') as store:
            resp = self.client.post(URL, json=BODY)
        self.assertEqual(resp.status_code, 404)
        body = resp.get_data(as_text=True)
        self.assertIn('not on the remote', body)
        self.assertNotIn('not a currently-listed', body)
        store.assert_not_called()
        self.assertEqual(len(self._git_calls(['fetch'])), 1)
        self.assertEqual(len(self._git_calls(['rev-parse', '--verify'])), 1)


if __name__ == '__main__':
    unittest.main()
