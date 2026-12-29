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


def _record(source, sha, verdict='hold'):
    return {'verdict': verdict, 'source': source, 'verifiedAt': '2026-01-01T00:00:00Z', 'sha': sha}


class MergeHoldGateTests(unittest.TestCase):
    def setUp(self):
        self.qdir = tempfile.mkdtemp(prefix='hold-gate-')
        self.addCleanup(shutil.rmtree, self.qdir, True)
        self.app_stub = types.ModuleType('app')
        self.app_stub._branch_cache_lock = threading.Lock()
        self.app_stub._branch_fetch_state = {'at': 1000.0}
        self.app_stub.queue_dir = lambda: Path(self.qdir)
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

    # A person's merge verdict on the current head is the yes to merge, never a hold.
    def test_a_persons_merge_verdict_proceeds(self):
        for source in ('chat', 'manual'):
            with self.subTest(source=source):
                ctx = self._call({_A: {_CURRENT: _record(source, _CURRENT, 'merge')}})
                self.assertEqual(ctx['match']['branch'], _A)

    # Every other verdict of a person refuses, also a missing or unknown one, and force does not bypass it.
    def test_every_other_verdict_of_a_person_refuses(self):
        for source in ('chat', 'manual'):
            for verdict in ('hold', 'needs-work', 'discard', '', None, 'MERGE', 'maybe'):
                for force in (False, True):
                    with self.subTest(source=source, verdict=verdict, force=force), self.assertRaises(PermissionError):
                        self._call({_A: {_CURRENT: _record(source, _CURRENT, verdict)}}, force=force)
        no_verdict = _record('chat', _CURRENT)
        del no_verdict['verdict']
        with self.assertRaises(PermissionError):
            self._call({_A: {_CURRENT: no_verdict}})

    # An older merge verdict does not lift a hold on the current head.
    def test_a_merge_verdict_on_an_older_sha_does_not_lift_a_current_hold(self):
        with self.assertRaises(PermissionError):
            self._call({_A: {_OLD: _record('chat', _OLD, 'merge'), _CURRENT: _record('chat', _CURRENT)}})

    # A hold recorded by something other than a person (not chat or manual) does not refuse, even on the current head.
    def test_a_hold_from_another_source_does_not_refuse(self):
        ctx = self._call({_A: {_CURRENT: _record('pipeline', _CURRENT)}})
        self.assertEqual(ctx['match']['branch'], _A)

    # A chat hold on the current head refuses even when forced, the same as a manual hold.
    def test_chat_hold_on_current_head_refuses_even_when_forced(self):
        with self.assertRaises(PermissionError) as cm:
            self._call({_A: {_CURRENT: _record('chat', _CURRENT)}}, force=True)
        self.assertIn('chat', str(cm.exception))

    # 3. A hold recorded only on an older sha does not refuse.
    def test_hold_only_on_older_sha_does_not_refuse(self):
        ctx = self._call({_A: {_OLD: _record('chat', _OLD)}})
        self.assertEqual(ctx['match']['branch'], _A)

    # 4. No hold on any sha proceeds unchanged.
    def test_no_hold_proceeds(self):
        ctx = self._call({})
        self.assertEqual(ctx['match']['branch'], _A)

    # The dashboard's own project comes without a queue folder in its scope: the check reads the dashboard's own queue (2026-12-28: every merge of it answered 500).
    def test_a_project_without_a_queue_folder_in_its_scope_uses_the_dashboards_own(self):
        listed = [{'branch': _A, 'mainBranch': 'main', 'title': _A, 'headSha': _CURRENT}]
        rows = types.ModuleType('merge_gate_rows')
        rows.merge_gate_rows = lambda branch: (listed, 1000.0)
        patcher = mock.patch.dict(sys.modules, {'merge_gate_rows': rows})
        patcher.start()
        self.addCleanup(patcher.stop)
        verdict_store._save_verdicts(self.qdir, {_A: {_CURRENT: _record('chat', _CURRENT, 'merge')}})
        self.assertEqual(route._validate_and_authorize_merge(Path('/nonexistent-repo'), _A, False, scope=None)['match']['branch'], _A)
        verdict_store._save_verdicts(self.qdir, {_A: {_CURRENT: _record('chat', _CURRENT)}})
        with self.assertRaises(PermissionError):
            route._validate_and_authorize_merge(Path('/nonexistent-repo'), _A, False, scope=None)


if __name__ == '__main__':
    unittest.main()
