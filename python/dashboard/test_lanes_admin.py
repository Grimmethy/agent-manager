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
        self._reconcile = mock.patch.object(la, 'reconcile_now', return_value={'state': 'ok'})
        self._reconcile.start()
        app = Flask(__name__)
        app.register_blueprint(la.lanes_admin_bp)
        self.client = app.test_client()

    def tearDown(self):
        self._reconcile.stop()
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
        self.assertEqual(la.reconcile_now.call_count, 0)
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
        self.assertEqual(la.reconcile_now.call_count, 0)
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
        self.assertEqual(la.reconcile_now.call_count, 0)
        self.assertEqual(self.client.delete('/api/lanes/' + HOST).status_code, 403)
        self.assertEqual(la.reconcile_now.call_count, 0)
        self.assertEqual(self.client.post('/api/lanes/' + HOST + '/enabled', json={'enabled': False}).status_code, 403)
        self.assertEqual(la.reconcile_now.call_count, 0)
        with self.assertRaises(la.LaneRefused) as cm:
            la.write_lanes([LANE_A, dict(LANE_B, id=HOST)])
        self.assertEqual(cm.exception.status, 409)
        self.assertEqual(la.reconcile_now.call_count, 0)
        self.assertEqual(self.bytes_now(), before)

    def test_enable_on_refused_when_record_not_clean(self):
        self.put([LANE_A])
        before = self.bytes_now()
        self.record([dict(LANE_A, enabled=True)], clean=False)
        r = self.client.post('/api/lanes/worker-a/enabled', json={'enabled': True})
        self.assertEqual(r.status_code, 409)
        self.assertEqual(self.bytes_now(), before)

    def test_enable_on_refused_when_record_keyed_to_other_bytes(self):
        self.put([LANE_A])
        before = self.bytes_now()
        self.record([dict(LANE_A, enabled=True), LANE_B], clean=True)
        r = self.client.post('/api/lanes/worker-a/enabled', json={'enabled': True})
        self.assertEqual(r.status_code, 409)
        self.assertEqual(self.bytes_now(), before)

    def test_enable_on_refused_when_record_is_malformed(self):
        self.put([LANE_A])
        before = self.bytes_now()
        (self.dir / la.RECORD_NAME).write_text('{not json')
        self.assertEqual(la.read_record(), {})
        r = self.client.post('/api/lanes/worker-a/enabled', json={'enabled': True})
        self.assertEqual(r.status_code, 409)
        self.assertEqual(self.bytes_now(), before)

    def test_read_entries_missing_file_is_empty(self):
        self.assertEqual(la.read_entries(), [])

    def test_read_entries_unwraps_lanes_object(self):
        self.lanes.write_bytes(json.dumps({'lanes': [LANE_A]}).encode('utf-8'))
        self.assertEqual(la.read_entries(), [LANE_A])

    def test_read_entries_refuses_non_list(self):
        for payload in (b'{"lanes": 5}', b'5'):
            self.lanes.write_bytes(payload)
            with self.assertRaises(la.LaneRefused) as cm:
                la.read_entries()
            self.assertEqual(cm.exception.status, 409)

    def test_serialize_ends_with_newline_and_round_trips(self):
        data = la.serialize([LANE_A])
        self.assertTrue(data.endswith(b'\n'))
        self.assertEqual(json.loads(data), [LANE_A])

    def test_sha256_hex_matches_hashlib(self):
        self.assertEqual(la.sha256_hex(b'abc'), hashlib.sha256(b'abc').hexdigest())

    def test_norm_id_strips_and_lowercases(self):
        self.assertEqual(la._norm_id('  Worker-A '), 'worker-a')
        self.assertEqual(la._norm_id(None), '')

    def test_host_id_matched_after_normalising(self):
        self.put([LANE_A])
        r = self.client.post('/api/lanes', json={'entry': dict(LANE_A, id=' WORKER-TESTHOST ')})
        self.assertEqual(r.status_code, 403)

    def test_was_enabled_defaults_true_and_rejects_non_dict(self):
        self.assertTrue(la._was_enabled({'id': 'x'}))
        self.assertFalse(la._was_enabled({'id': 'x', 'enabled': False}))
        self.assertFalse(la._was_enabled('worker-a'))

    def test_successful_write_stores_exact_bytes_and_no_temp(self):
        la.write_lanes([LANE_A])
        self.assertEqual(self.bytes_now(), la.serialize([LANE_A]))
        self.assertEqual(glob.glob(str(self.dir / (la.TMP_PREFIX + '*'))), [])

    def test_cleanup_temps_removes_stale_temp_only(self):
        self.put([LANE_A])
        stale = self.dir / (la.TMP_PREFIX + 'x')
        stale.write_bytes(b'junk')
        la._cleanup_temps(self.dir)
        self.assertFalse(stale.exists())
        self.assertEqual(self.bytes_now(), la.serialize([LANE_A]))

    def test_reconcile_uses_provider_when_set(self):
        la.set_reconcile_provider(lambda: {'state': 'ok'})
        try:
            self.assertEqual(la.reconcile_now(), {'state': 'ok'})
        finally:
            la.set_reconcile_provider(None)

    def test_reconcile_reports_pending_without_provider(self):
        self._reconcile.stop()
        try:
            self.assertEqual(la.reconcile_now()['state'], 'pending')
            result = la.write_lanes([LANE_A])
            self.assertEqual(result['reconcile']['state'], 'pending')
        finally:
            self._reconcile.start()


if __name__ == '__main__':
    unittest.main()
