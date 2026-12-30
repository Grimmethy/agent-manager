# Tests for routes/lanes_admin.py. Run from the repo root: .venv/bin/python -m unittest python.dashboard.test_lanes_admin -v
import glob
import hashlib
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from flask import Flask  # noqa: E402
from routes import lanes_admin as la  # noqa: E402

HOST = 'worker-testhost'
LANE_A = {'id': 'worker-a', 'gpu': '3090', 'ollamaUrl': 'http://127.0.0.1:11435', 'model': 'qwen2.5', 'enabled': False}
LANE_B = {'id': 'worker-b', 'gpu': '4090', 'ollamaUrl': 'http://127.0.0.1:11436', 'model': 'qwen2.5', 'enabled': False}


class LanesAdminTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.lanes = self.dir / 'lanes.json'
        self._env = mock.patch.dict(os.environ, {'AGENT_MANAGER_LANES_PATH': str(self.lanes)})
        self._env.start()
        self._host = mock.patch.object(la, 'host_lane_id', return_value=HOST)
        self._host.start()
        la.set_reconcile_provider(None)
        app = Flask(__name__)
        app.register_blueprint(la.lanes_admin_bp)
        self.client = app.test_client()

    def tearDown(self):
        self._host.stop()
        self._env.stop()
        self._tmp.cleanup()

    def put(self, entries):
        self.lanes.write_bytes(la.serialize(entries))

    def bytes_now(self):
        return self.lanes.read_bytes()

    def record(self, entries, clean):
        sha = hashlib.sha256(la.serialize(entries)).hexdigest()
        (self.dir / la.RECORD_NAME).write_text(json.dumps({sha: {'clean': clean}}))

    def test_refuses_invalid_candidate_and_leaves_bytes_and_no_temp(self):
        self.put([LANE_A])
        before = self.bytes_now()
        with self.assertRaises(la.LaneRefused) as cm:
            la.write_lanes([LANE_A, {'id': 'broken'}])
        self.assertEqual(cm.exception.status, 422)
        self.assertEqual(self.bytes_now(), before)
        self.assertEqual(glob.glob(str(self.dir / (la.TMP_PREFIX + '*'))), [])

    def test_two_writes_leave_exactly_one_bak_with_pre_second_write_bytes(self):
        la.write_lanes([LANE_A])
        before_second = self.bytes_now()
        la.write_lanes([LANE_A, LANE_B])
        bak = self.dir / 'lanes.json.bak'
        self.assertEqual(glob.glob(str(self.dir / '*.bak')), [str(bak)])
        self.assertEqual(bak.read_bytes(), before_second)

    def test_enable_on_refused_without_clean_record_file_unchanged(self):
        self.put([LANE_A])
        before = self.bytes_now()
        r = self.client.post('/api/lanes/worker-a/enabled', json={'enabled': True})
        self.assertEqual(r.status_code, 409)
        self.assertEqual(self.bytes_now(), before)

    def test_enable_on_with_clean_record_succeeds(self):
        self.put([LANE_A])
        self.record([dict(LANE_A, enabled=True)], clean=True)
        r = self.client.post('/api/lanes/worker-a/enabled', json={'enabled': True})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self.assertIs(json.loads(self.bytes_now())[0]['enabled'], True)

    def test_enable_off_needs_no_record(self):
        self.put([dict(LANE_A, enabled=True)])
        r = self.client.post('/api/lanes/worker-a/enabled', json={'enabled': False})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self.assertIs(json.loads(self.bytes_now())[0]['enabled'], False)

    def test_host_lane_change_refused_and_file_unchanged(self):
        self.put([LANE_A])
        before = self.bytes_now()
        self.assertEqual(self.client.post('/api/lanes', json={'entry': dict(LANE_A, id=HOST)}).status_code, 403)
        self.assertEqual(self.client.delete('/api/lanes/' + HOST).status_code, 403)
        self.assertEqual(self.client.post('/api/lanes/' + HOST + '/enabled', json={'enabled': False}).status_code, 403)
        with self.assertRaises(la.LaneRefused) as cm:
            la.write_lanes([LANE_A, dict(LANE_B, id=HOST)])
        self.assertEqual(cm.exception.status, 409)
        self.assertEqual(self.bytes_now(), before)

    def test_reconcile_reports_pending_without_provider(self):
        self.assertEqual(la.reconcile_now()['state'], 'pending')
        result = la.write_lanes([LANE_A])
        self.assertEqual(result['reconcile']['state'], 'pending')


if __name__ == '__main__':
    unittest.main()
