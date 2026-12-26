# Pins the refusal texts and gate behaviours of _validate_and_authorize_merge.
# Run from the repository root: python3 -m unittest python/dashboard/test_merge_gate_refusals.py
# The route module is loaded from its file with stub modules for flask and its top-level helpers.
# app and branch_projects are stubbed per test, and subprocess and socket are guarded, so nothing reaches git, the network or a remote.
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
    spec = importlib.util.spec_from_file_location('pipeline_1_more_under_test', _ROUTE)
    module = importlib.util.module_from_spec(spec)
    with mock.patch.dict(sys.modules, stubs):
        spec.loader.exec_module(module)
    return module


route = _load_route_module()


def _entry(name, **extra):
    entry = {'branch': name, 'mainBranch': 'main', 'title': name}
    entry.update(extra)
    return entry


class MergeGateRefusalTests(unittest.TestCase):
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
        for target in ('subprocess.run', 'subprocess.Popen', 'subprocess.check_output', 'socket.socket'):
            guard = mock.patch(target, side_effect=AssertionError(target + ' reached from a merge-gate test'))
            guard.start()
            self.addCleanup(guard.stop)

    def _call(self, branch, listed, force=False, scope=None):
        self.app_stub.list_unmerged_branches.return_value = listed
        self.mgr_stub.merge_gate_rows.return_value = (listed, self.app_stub._branch_fetch_state['at'])
        return route._validate_and_authorize_merge(Path('/nonexistent-repo'), branch, force, scope=scope)

    # 1. Not listed: the branch is absent from the fresh list, so LookupError with today's text.
    def test_not_listed_raises_lookup_error(self):
        with self.assertRaises(LookupError) as cm:
            self._call(_A, listed=[_entry(_B)])
        self.assertEqual(str(cm.exception), "'agent/example-a' is not a currently-listed, pushed-but-unmerged agent/* branch")

    # 2. Hub sibling conflict: a still-listed sibling in the same hub blocks the merge unless forced.
    def _sibling_listing(self):
        return [_entry(_A, hubSiblingConflicts=[_B]), _entry(_B)]

    def test_hub_sibling_conflict_raises_permission_error(self):
        with self.assertRaises(PermissionError) as cm:
            self._call(_A, listed=self._sibling_listing())
        self.assertEqual(
            str(cm.exception),
            "'agent/example-a' would conflict with still-unmerged sibling branch(es) in the same "
            "coordinator hub: agent/example-b. Merge the sibling(s) first (in dependency order), "
            "or resolve the overlap by hand, rather than merging this one independently. "
            'Re-send with {"force": true} only if you have already verified the resolution.')

    def test_hub_sibling_conflict_passes_with_force(self):
        result = self._call(_A, listed=self._sibling_listing(), force=True)
        self.assertEqual(result['match']['branch'], _A)

    # 3. Piece not ready: a piece branch is judged on its own readiness; force never passes it.
    def _piece_listing(self, depends_on):
        piece = {'id': 'piece-1', 'readyToMerge': False, 'phase': 'review'}
        if depends_on:
            piece['dependsOn'] = ['piece-0']
        hub = {'id': 'hub-1', 'readyToMerge': False, 'pieceBranches': {'piece-1': _A}, 'subTasks': [piece]}
        return [_entry(_A, hub=hub)]

    def test_piece_not_ready_with_depends_on_raises_permission_error(self):
        with self.assertRaises(PermissionError) as cm:
            self._call(_A, listed=self._piece_listing(depends_on=True))
        self.assertEqual(
            str(cm.exception),
            "'agent/example-a' is piece piece-1 of coordinator hub hub-1, which is not ready to merge yet "
            "(phase: review; waits on piece(s): piece-0). Merge its prerequisite piece(s) first.")

    def test_piece_not_ready_without_depends_on_raises_permission_error(self):
        with self.assertRaises(PermissionError) as cm:
            self._call(_A, listed=self._piece_listing(depends_on=False))
        self.assertEqual(
            str(cm.exception),
            "'agent/example-a' is piece piece-1 of coordinator hub hub-1, which is not ready to merge yet "
            "(phase: review). Merge its prerequisite piece(s) first.")

    def test_piece_not_ready_still_raises_with_force(self):
        with self.assertRaises(PermissionError):
            self._call(_A, listed=self._piece_listing(depends_on=True), force=True)

    # 4. Hub not finished: the whole-hub gate, with and without the integration gate part.
    def _hub_listing(self, gate):
        hub = {'id': 'hub-2', 'readyToMerge': False, 'progress': {'done': 1, 'total': 3}, 'pieceBranches': {}}
        if gate is not None:
            hub['integrationGate'] = {'status': gate}
        return [_entry(_A, hub=hub)]

    def test_hub_not_finished_with_gate_raises_permission_error(self):
        with self.assertRaises(PermissionError) as cm:
            self._call(_A, listed=self._hub_listing(gate='pending'))
        self.assertEqual(
            str(cm.exception),
            "'agent/example-a' belongs to coordinator hub hub-2 which is not finished (1/3 task(s) done, "
            "integration gate pending). Merging now would ship an incomplete decomposition. "
            'Re-send with {"force": true} only if you have verified the branch is actually complete.')

    def test_hub_not_finished_without_gate_raises_permission_error(self):
        with self.assertRaises(PermissionError) as cm:
            self._call(_A, listed=self._hub_listing(gate=None))
        self.assertEqual(
            str(cm.exception),
            "'agent/example-a' belongs to coordinator hub hub-2 which is not finished (1/3 task(s) done). "
            "Merging now would ship an incomplete decomposition. "
            'Re-send with {"force": true} only if you have verified the branch is actually complete.')

    def test_hub_not_finished_passes_with_force(self):
        result = self._call(_A, listed=self._hub_listing(gate='pending'), force=True)
        self.assertEqual(result['match']['branch'], _A)

    # 5. Fetch failure. With a scope, the exception from refresh_branches comes out as the same object.
    def test_fetch_failure_with_scope_comes_out_unchanged(self):
        err = RuntimeError('fetch failed')
        self.bp_stub.refresh_branches.side_effect = err
        with self.assertRaises(RuntimeError) as cm:
            route._validate_and_authorize_merge(Path('/nonexistent-repo'), _A, False, scope={'qdir': '/nonexistent-queue'})
        self.assertIs(cm.exception, err)

    # Without a scope, a fetch that did not finish leaves the old time in _branch_fetch_state,
    # so fetchedAt must report that old time unchanged.
    def test_fetch_failure_without_scope_keeps_old_fetched_at(self):
        self.app_stub._branch_fetch_state['at'] = 1234.5
        result = self._call(_A, listed=[_entry(_A)])
        self.assertEqual(result['fetchedAt'], 1234.5)

    # 6. A name in hubSiblingConflicts that is not in the current list does not block.
    def test_sibling_not_in_current_list_does_not_block(self):
        result = self._call(_A, listed=[_entry(_A, hubSiblingConflicts=['agent/example-gone'])])
        self.assertEqual(result['match']['branch'], _A)

    # 7. This function does not look at verdicts. The verdict check lives elsewhere, not here.
    def test_listed_branch_without_verdict_or_hub_is_allowed(self):
        result = self._call(_A, listed=[_entry(_A)])
        self.assertEqual(result['match']['branch'], _A)


if __name__ == '__main__':
    unittest.main()
