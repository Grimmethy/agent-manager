import os
import sys
import threading
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import branch_build_gate as gate  # noqa: E402


class Build:
    """A build that can be held open: it counts its runs and how many ran at the same time."""

    def __init__(self):
        self.runs = 0
        self.running = 0
        self.most_at_once = 0
        self.release = threading.Event()
        self.entered = threading.Event()
        self._lock = threading.Lock()

    def __call__(self):
        with self._lock:
            self.runs += 1
            number = self.runs
            self.running += 1
            self.most_at_once = max(self.most_at_once, self.running)
        self.entered.set()
        self.release.wait(5)
        with self._lock:
            self.running -= 1
        return 'list-%d' % number


def start(fn):
    box = {}

    def body():
        try:
            box['value'] = fn()
        except Exception as exc:  # noqa: BLE001
            box['error'] = exc
    t = threading.Thread(target=body, daemon=True)
    t.start()
    return t, box


def waiting(key, n, timeout=3):
    """Wait until n callers have arrived at the gate for key beyond the one that is building (they are blocked on its lock)."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        if gate._arrivals_for_test(key) >= n:
            return True
        time.sleep(0.01)
    return False


class GateTests(unittest.TestCase):
    def setUp(self):
        gate.reset()
        self.addCleanup(gate.reset)

    def test_one_caller_builds_and_gets_its_result(self):
        b = Build(); b.release.set()
        self.assertEqual(gate.run('repo', b), 'list-1')
        self.assertEqual(gate.run('repo', b), 'list-2', 'nothing was running: a later caller builds again')
        self.assertEqual(gate.stats(), {'builds': 2, 'shared': 0})

    def test_readers_that_arrive_during_a_build_wait_and_share_it(self):
        b = Build()
        first, box1 = start(lambda: gate.run('repo', b))
        self.assertTrue(b.entered.wait(3))
        others = [start(lambda: gate.run('repo', b)) for _ in range(8)]
        self.assertTrue(waiting('repo', 9))
        self.assertEqual(b.runs, 1, 'nobody else started a build')
        b.release.set()
        for t, _ in [(first, box1)] + others:
            t.join(5)
        self.assertEqual([box['value'] for _, box in others], ['list-1'] * 8)
        self.assertEqual(box1['value'], 'list-1')
        self.assertEqual((b.runs, b.most_at_once), (1, 1))
        self.assertEqual(gate.stats(), {'builds': 1, 'shared': 8})

    def test_a_caller_that_must_see_its_own_change_does_not_take_a_build_that_was_already_running(self):
        b = Build()
        first, _ = start(lambda: gate.run('repo', b))
        self.assertTrue(b.entered.wait(3))
        forced = [start(lambda: gate.run('repo', b, must_start_after_arrival=True)) for _ in range(5)]
        reader, reader_box = start(lambda: gate.run('repo', b))
        self.assertTrue(waiting('repo', 7))
        b.release.set()
        for t, _ in forced + [(first, None), (reader, None)]:
            t.join(5)
        self.assertEqual(sorted(box['value'] for _, box in forced), ['list-2'] * 5, 'ONE more build, started after they arrived, serves all five')
        self.assertIn(reader_box['value'], ('list-1', 'list-2'))
        self.assertEqual((b.runs, b.most_at_once), (2, 1), 'never two at once')

    def test_projects_do_not_wait_for_each_other(self):
        a, c = Build(), Build()
        ta, box_a = start(lambda: gate.run('repo-a', a))
        self.assertTrue(a.entered.wait(3))
        c.release.set()
        self.assertEqual(gate.run('repo-c', c), 'list-1', 'another project builds while repo-a is still building')
        a.release.set(); ta.join(5)
        self.assertEqual(box_a['value'], 'list-1')

    def test_a_build_that_raises_is_not_shared_and_the_next_caller_builds(self):
        calls = []
        go = threading.Event(); entered = threading.Event()

        def failing():
            calls.append('fail'); entered.set(); go.wait(5)
            raise RuntimeError('git fetch failed')

        def working():
            calls.append('ok')
            return 'good'
        t1, box1 = start(lambda: gate.run('repo', failing))
        self.assertTrue(entered.wait(3))
        t2, box2 = start(lambda: gate.run('repo', working))
        self.assertTrue(waiting('repo', 2))
        go.set(); t1.join(5); t2.join(5)
        self.assertIsInstance(box1.get('error'), RuntimeError)
        self.assertEqual(box2.get('value'), 'good')
        self.assertEqual(calls, ['fail', 'ok'])
        self.assertEqual(gate.run('repo', working), 'good', 'the gate is not left locked by the failure')

    def test_the_switch_off_calls_the_build_directly(self):
        b = Build()
        with mock.patch.dict(os.environ, {'AGENT_MANAGER_BRANCH_BUILD_GATE': 'false'}):
            t1, _ = start(lambda: gate.run('repo', b))
            self.assertTrue(b.entered.wait(3))
            t2, _ = start(lambda: gate.run('repo', b))
            deadline = time.time() + 3
            while b.runs < 2 and time.time() < deadline:
                time.sleep(0.01)
            self.assertEqual((b.runs, b.most_at_once), (2, 2), 'as before: both build at the same time')
            b.release.set(); t1.join(5); t2.join(5)
        self.assertEqual(gate.stats(), {'builds': 0, 'shared': 0})


try:
    import app  # noqa: E402
except ModuleNotFoundError:      # a bare interpreter without Flask: the app-level test skips
    app = None


@unittest.skipIf(app is None, 'the dashboard app is not importable here')
class ListBuildsGoThroughTheGate(unittest.TestCase):
    def setUp(self):
        gate.reset()
        self.addCleanup(gate.reset)

    def test_ten_cold_requests_for_one_project_run_one_build_and_another_project_is_not_held_up(self):
        b = Build()
        seen = []

        def fake(force_fetch=True, repo_root=None, pipeline_dir=None, fetch_timeout=30):
            seen.append((force_fetch, repo_root))
            return [{'branch': b()}]
        with mock.patch.object(app, '_build_unmerged_branch_list', side_effect=fake):
            first, _ = start(lambda: app._list_unmerged_branches_uncached(force_fetch=False))
            self.assertTrue(b.entered.wait(3))
            readers = [start(lambda: app._list_unmerged_branches_uncached(force_fetch=False)) for _ in range(9)]
            self.assertTrue(waiting('', 10))
            other = Build(); other.release.set()
            with mock.patch.object(app, '_build_unmerged_branch_list', side_effect=lambda **kw: [{'branch': other()}]):
                self.assertEqual(app._list_unmerged_branches_uncached(force_fetch=True, repo_root='/other/repo'), [{'branch': 'list-1'}])
            b.release.set()
            first.join(5)
            for t, _ in readers:
                t.join(5)
        self.assertEqual([box['value'] for _, box in readers], [[{'branch': 'list-1'}]] * 9)
        self.assertEqual((b.runs, b.most_at_once), (1, 1))
        self.assertEqual(seen, [(False, None)])

    def test_a_forced_request_is_keyed_by_its_project_and_asks_for_a_build_after_its_arrival(self):
        calls = []
        with mock.patch.object(gate, 'run', side_effect=lambda key, build, must_start_after_arrival=False: calls.append((key, must_start_after_arrival)) or build()):
            with mock.patch.object(app, '_build_unmerged_branch_list', return_value=['x']) as real:
                self.assertEqual(app._list_unmerged_branches_uncached(force_fetch=True, repo_root='/r', pipeline_dir='/p', fetch_timeout=7), ['x'])
                self.assertEqual(app._list_unmerged_branches_uncached(force_fetch=False), ['x'])
        self.assertEqual(calls, [('/r', True), ('', False)])
        self.assertEqual(real.call_args_list[0].kwargs, {'force_fetch': True, 'repo_root': '/r', 'pipeline_dir': '/p', 'fetch_timeout': 7})


if __name__ == '__main__':
    unittest.main()
