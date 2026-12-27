# Pins the person-hold merge refusal in _validate_and_authorize_merge.
# Run from the repository root: python3 -m unittest python/dashboard/test_merge_hold_gate.py
# The route module is loaded from its file with stub modules, and the verdict store is written to a temp queue dir (scope qdir),
# so nothing touches the live queue, git, the network or a remote.
import importlib.util
import os
import shutil
import sys
import tempfile
import threading
import types
import unittest
from pathlib import Path
from unittest import mock

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROUTE = os.path.join(_HERE, 'routes', 'pipeline_1_more.py')
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)
import verdict_store  # noqa: E402

_A = 'agent/example-a'
_CURRENT = 'abc123'
_OLD = 'old999'


def _load_route_module():
    flask_stub = types.ModuleType('flask')
    for name in ('Blueprint', 'abort', 'jsonify', 'request'):
        setattr(flask_stub, name, mock.MagicMock())
    stubs = {
        'flask': flask_stub,
        'drain_registry': mock.MagicMock(),
        'stale_branch_lookup': mock.MagicMock(),
        'forge_mode': mock.MagicMock(),
    }
    spec = importlib.util.spec_from_file_location('pipeline_1_more_hold_under_test', _ROUTE)
    module = importlib.util.module_from_spec(spec)
    with mock.patch.dict(sys.modules, stubs):
        spec.loader.exec_module(module)
    return module


route = _load_route_module()


def _record(source, sha):
    return {'verdict': 'merge', 'source': source, 'verifiedAt': '2026-01-01T00:00:00Z', 'sha': sha}


class MergeHoldGateTests(unittest.TestCase):
    def setUp(self):
        self.qdir = tempfile.mkdtemp(prefix='hold-gate-')
        self.addCleanup(shutil.rmtree, self.qdir, True)
        self.app_stub = types.ModuleType('app')
        self.app_stub._branch_cache_lock = threading.Lock()
        self.app_stub._branch_fetch_state = {'at': 1000.0}
        self.bp_stub = types.ModuleType('branch_projects')
        self.bp_stub.refresh_branches = mock.MagicMock(return_value=[])
        patcher = mock.patch.dict(sys.modules, {'app': self.app_stub, 'branch_projects': self.bp_stub})
        patcher.start()
        self.addCleanup(patcher.stop)
        for target in ('subprocess.run', 'subprocess.Popen', 'subprocess.check_output', 'socket.socket'):
            guard = mock.patch(target, side_effect=AssertionError(target + ' reached from a hold-gate test'))
            guard.start()
            self.addCleanup(guard.stop)

    def _call(self, store, force=False):
        verdict_store._save_verdicts(self.qdir, store)
        listed = [{'branch': _A, 'mainBranch': 'main', 'title': _A, 'headSha': _CURRENT}]
        self.bp_stub.refresh_branches.return_value = listed
        return route._validate_and_authorize_merge(Path('/nonexistent-repo'), _A, force, scope={'qdir': self.qdir})

    # 1. A chat hold on the current head refuses, and the message names the kind and the head sha.
    def test_chat_hold_on_current_head_refuses(self):
        with self.assertRaises(PermissionError) as cm:
            self._call({_A: {_CURRENT: _record('chat', _CURRENT)}})
        self.assertIn('chat', str(cm.exception))
        self.assertIn(_CURRENT, str(cm.exception))

    # 2. A manual hold on the current head refuses the same way, and force does not bypass it.
    def test_manual_hold_on_current_head_refuses_even_when_forced(self):
        with self.assertRaises(PermissionError) as cm:
            self._call({_A: {_CURRENT: _record('manual', _CURRENT)}}, force=True)
        self.assertIn('manual', str(cm.exception))
        self.assertIn(_CURRENT, str(cm.exception))

    # 3. A hold recorded only on an older sha does not refuse.
    def test_hold_only_on_older_sha_does_not_refuse(self):
        ctx = self._call({_A: {_OLD: _record('chat', _OLD)}})
        self.assertEqual(ctx['match']['branch'], _A)

    # 4. No hold on any sha proceeds unchanged.
    def test_no_hold_proceeds(self):
        ctx = self._call({})
        self.assertEqual(ctx['match']['branch'], _A)


if __name__ == '__main__':
    unittest.main()
