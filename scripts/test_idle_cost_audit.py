"""Tests for origin_of() in idle-cost-audit.py. Uses a fake proc root in a temp directory."""
import importlib.util
import os
import tempfile
import unittest

_HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location('idle_cost_audit', os.path.join(_HERE, 'idle-cost-audit.py'))
audit = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(audit)


def make_proc(root, pid, ppid, argv):
    d = os.path.join(root, str(pid))
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, 'stat'), 'w') as f:
        f.write('%d (proc) S %d ' % (pid, ppid) + ' '.join(['0'] * 20) + '\n')
    with open(os.path.join(d, 'cmdline'), 'wb') as f:
        f.write(b''.join(a.encode() + b'\0' for a in argv))


class OriginOfTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = self._tmp.name

    def tearDown(self):
        self._tmp.cleanup()

    def test_plugin_and_server_without_forge_is_not_forge_plugin_server(self):
        # Contains both 'plugin' and 'server' but does not name the forge plugin server.
        make_proc(self.root, 100, 1, ['python3', 'server/app.py', '--plugin-dir', 'workers/server'])
        self.assertEqual(audit.origin_of(self.root, 100), 'other')

    def test_cmdline_naming_forge_plugin_server_is_labelled(self):
        make_proc(self.root, 200, 1, ['/venv/bin/python', 'plugins/forge-plugin/server/app.py'])
        self.assertEqual(audit.origin_of(self.root, 200), 'forge plugin server')

    def test_ancestor_lane_label_is_inherited(self):
        # 300 has no lane name itself; its parent 301 is a queue-watcher worker.
        make_proc(self.root, 300, 301, ['node', 'pool-projects.js'])
        make_proc(self.root, 301, 1, ['bash', 'queue-watcher.sh', 'worker-7'])
        self.assertEqual(audit.origin_of(self.root, 300), 'queue-watcher.sh worker-7')

    def test_lane_instance_suffix_reviewer_is_kept(self):
        make_proc(self.root, 400, 1, ['python3', 'local-worker.sh', 'reviewer-3'])
        self.assertEqual(audit.origin_of(self.root, 400), 'local-worker.sh reviewer-3')

    def test_claude_session_is_labelled(self):
        make_proc(self.root, 500, 1, ['/usr/bin/claude', '--print'])
        self.assertEqual(audit.origin_of(self.root, 500), 'CLAUDE-SESSION')

    def test_dashboard_app_is_labelled(self):
        make_proc(self.root, 600, 1, ['python3', 'dashboard/app.py'])
        self.assertEqual(audit.origin_of(self.root, 600), 'dashboard app.py')

    def test_ollama_is_labelled(self):
        make_proc(self.root, 700, 1, ['/usr/local/bin/ollama', 'serve'])
        self.assertEqual(audit.origin_of(self.root, 700), 'ollama')

    def test_forge_and_server_without_plugin_is_not_forge_plugin_server(self):
        make_proc(self.root, 800, 1, ['python3', 'forge/server/app.py'])
        self.assertEqual(audit.origin_of(self.root, 800), 'other')

    def test_walk_stops_after_25_ancestors(self):
        # Chain 1000 -> 1001 -> ... -> 1026 -> 1 (pid 1000 is depth 0, pid 1024 is depth 24, pid 1025 is depth 25).
        # origin_of checks depths 0..24 only (range(25)).
        for pid in range(1000, 1027):
            make_proc(self.root, pid, pid + 1 if pid < 1026 else 1, ['node', 'step.js'])
        make_proc(self.root, 1024, 1025, ['bash', 'apply-loop.sh'])
        self.assertEqual(audit.origin_of(self.root, 1000), 'apply-loop.sh')
        make_proc(self.root, 1024, 1025, ['node', 'step.js'])
        make_proc(self.root, 1025, 1026, ['bash', 'apply-loop.sh'])
        self.assertEqual(audit.origin_of(self.root, 1000), 'other')


if __name__ == '__main__':
    unittest.main()
