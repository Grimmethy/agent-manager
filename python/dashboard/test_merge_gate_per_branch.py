# Pins that the unscoped merge gate reads one branch and its hub siblings through merge_gate_rows, never the whole list.
# Run from the repository root: python3 -m unittest python/dashboard/test_merge_gate_per_branch.py
import importlib.util
import os
import sys
import threading
import types
import unittest
from pathlib import Path
from unittest import mock

_ROUTE = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'routes', 'pipeline_1_more.py')
_A = 'agent/example-a'
_B = 'agent/example-b'
_C = 'agent/example-c'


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
    spec = importlib.util.spec_from_file_location('pipeline_1_more_per_branch_under_test', _ROUTE)
    module = importlib.util.module_from_spec(spec)
    with mock.patch.dict(sys.modules, stubs):
        spec.loader.exec_module(module)
    return module


route = _load_route_module()


def _entry(name, **extra):
    entry = {'branch': name, 'mainBranch': 'main', 'title': name}
    entry.update(extra)
    return entry


def _piece_hub(ready):
    piece = {'id': 'piece-1', 'readyToMerge': ready, 'phase': 'review'}
    return {'id': 'hub-1', 'readyToMerge': False, 'pieceBranches': {'piece-1': _A}, 'subTasks': [piece]}


def _unfinished_hub():
    return {'id': 'hub-2', 'readyToMerge': False, 'progress': {'done': 1, 'total': 3}, 'pieceBranches': {}, 'integrationGate': {'status': 'pending'}}


# Made-up listings: one per refusal, plus one allowed merge. Each maps a case name to (branch, full list).
CASES = {
    'not-listed': (_A, [_entry(_B)]),
    'hub-sibling-conflict': (_A, [_entry(_A, hubSiblingConflicts=[_B]), _entry(_B)]),
    'piece-not-ready': (_A, [_entry(_A, hub=_piece_hub(False))]),
    'hub-not-finished': (_A, [_entry(_A, hub=_unfinished_hub())]),
    'allowed': (_A, [_entry(_A), _entry(_C)]),
}
EXPECTED = {
    'not-listed': 'LookupError',
    'hub-sibling-conflict': 'PermissionError',
    'piece-not-ready': 'PermissionError',
    'hub-not-finished': 'PermissionError',
    'allowed': 'allow',
}


def _fresh_rows(branch, full):
    """What merge_gate_rows returns for branch: its own row plus the siblings it conflicts with, or [] when absent."""
    wanted = next((r for r in full if r['branch'] == branch), None)
    if wanted is None:
        return []
    names = {branch} | set(wanted.get('hubSiblingConflicts') or [])
    return [r for r in full if r['branch'] in names]


class MergeGatePerBranchTests(unittest.TestCase):
    def setUp(self):
        self.app_stub = types.ModuleType('app')
        self.app_stub._branch_cache_lock = threading.Lock()
        self.app_stub._branch_fetch_state = {'at': 1000.0}
        self.app_stub.list_unmerged_branches = mock.MagicMock(return_value=[])
        self.mgr_stub = types.ModuleType('merge_gate_rows')
        self.mgr_stub.merge_gate_rows = mock.MagicMock(return_value=([], 1000.0))
        self.bp_stub = types.ModuleType('branch_projects')
        self.bp_stub.refresh_branches = mock.MagicMock(return_value=[])
        patcher = mock.patch.dict(sys.modules, {'app': self.app_stub, 'branch_projects': self.bp_stub, 'merge_gate_rows': self.mgr_stub})
        patcher.start()
        self.addCleanup(patcher.stop)
        guard = mock.patch('subprocess.run', side_effect=AssertionError('subprocess.run reached from a merge-gate test'))
        guard.start()
        self.addCleanup(guard.stop)

    def _decide(self, branch, full, use_fresh):
        # Full-list decision: the gate gets every row of the list. Fresh decision: only the branch and its siblings.
        rows = _fresh_rows(branch, full) if use_fresh else full
        self.mgr_stub.merge_gate_rows.return_value = (rows, 1000.0)
        try:
            result = route._validate_and_authorize_merge(Path('/nonexistent-repo'), branch, False)
            return ('allow', result['match']['branch'])
        except (LookupError, PermissionError) as exc:
            return ('refuse', type(exc).__name__, str(exc))

    def test_plain_branch_never_lists_the_full_list(self):
        self.mgr_stub.merge_gate_rows.return_value = ([_entry(_A)], 1000.0)
        route._validate_and_authorize_merge(Path('/nonexistent-repo'), _A, False)
        self.app_stub.list_unmerged_branches.assert_not_called()
        self.mgr_stub.merge_gate_rows.assert_called_once_with(_A)

    def test_replay_gives_the_same_decision_for_every_case(self):
        for name, (branch, full) in CASES.items():
            with self.subTest(case=name):
                old = self._decide(branch, full, use_fresh=False)
                new = self._decide(branch, full, use_fresh=True)
                self.assertEqual(old, new)
                if EXPECTED[name] == 'allow':
                    self.assertEqual(old, ('allow', branch))
                else:
                    self.assertEqual(old[:2], ('refuse', EXPECTED[name]))


if __name__ == '__main__':
    unittest.main()
