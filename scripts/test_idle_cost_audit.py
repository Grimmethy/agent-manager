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


if __name__ == '__main__':
    unittest.main()
