"""Route tests for the sweeps marker: POST /api/pause/node sets it (source 'node pause'), POST /api/resume/node clears it.
The marker directory is a temporary directory, never the real one."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import app  # noqa: E402


class PauseSweepsRoutesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name) / 'disabled-workers'
        self._old = os.environ.get('AGENT_MANAGER_DISABLED_WORKERS_DIR')
        os.environ['AGENT_MANAGER_DISABLED_WORKERS_DIR'] = str(self.dir)
        self.client = app.app.test_client()

    def tearDown(self):
        if self._old is None:
            os.environ.pop('AGENT_MANAGER_DISABLED_WORKERS_DIR', None)
        else:
            os.environ['AGENT_MANAGER_DISABLED_WORKERS_DIR'] = self._old
        self.tmp.cleanup()

    def marker(self, scope):
        return self.dir / f'_pause-{scope}'

    def test_node_pause_sets_sweeps_marker_with_node_pause_source(self):
        r = self.client.post('/api/pause/node', json={'reason': 'test'})
        self.assertEqual(r.status_code, 200)
        self.assertTrue(self.marker('node').exists())
        self.assertEqual(json.loads(self.marker('sweeps').read_text())['source'], 'node pause')

    def test_node_resume_clears_sweeps_marker(self):
        self.client.post('/api/pause/node', json={})
        r = self.client.post('/api/resume/node')
        self.assertEqual(r.status_code, 200)
        self.assertFalse(self.marker('node').exists())
        self.assertFalse(self.marker('sweeps').exists())

    def test_global_pause_does_not_set_sweeps_marker(self):
        r = self.client.post('/api/pause/global', json={})
        self.assertEqual(r.status_code, 200)
        self.assertFalse(self.marker('sweeps').exists())

    def test_refused_scope_writes_nothing(self):
        r = self.client.post('/api/pause/bogus', json={})
        self.assertEqual(r.status_code, 400)
        self.assertFalse(self.dir.exists() and any(self.dir.iterdir()))


if __name__ == '__main__':
    unittest.main()
