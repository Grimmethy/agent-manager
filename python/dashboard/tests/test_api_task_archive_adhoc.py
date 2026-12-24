'''Manual archive from the adhoc queue (HUB1135 2/4): unclaimed archive, 404 naming the queue, live-claim refusal, dependents named.'''
import json
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent.parent))

import app  # noqa: E402


class TestArchiveAdhoc(unittest.TestCase):
    def setUp(self):
        root = Path(tempfile.mkdtemp())
        self.q = root / 'queue'
        self.inst = root / 'instances'
        self.inst.mkdir(parents=True)
        self.client = app.app.test_client()
        for name, value in (('queue_dir', self.q), ('instances_dir', self.inst)):
            p = mock.patch.object(app, name, return_value=value)
            p.start()
            self.addCleanup(p.stop)

    def put(self, state, task_id, **extra):
        d = self.q / state
        d.mkdir(parents=True, exist_ok=True)
        (d / f'{task_id}.json').write_text(json.dumps({'id': task_id, 'source': 'manual', 'status': 'pending', 'history': [], **extra}))

    def archive(self, state, task_id, **body):
        return self.client.post(f'/api/task/{state}/{task_id}/archive', json=body)

    def test_unclaimed_adhoc_task_archives_abandoned_with_manual_archive(self):
        self.put('adhoc', 'adhoc-x-1')
        r = self.archive('adhoc', 'adhoc-x-1', reason='not needed')
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self.assertEqual(r.get_json()['disposition'], 'abandoned')
        rec = json.loads((self.q / 'done' / '_archived_no_action' / 'adhoc-x-1.json').read_text())
        self.assertEqual(rec['terminalDisposition'], 'abandoned')
        manual = rec['manualArchive']
        self.assertEqual(manual['from'], 'adhoc')
        self.assertEqual(manual['reason'], 'not needed')
        self.assertIn('at', manual)
        self.assertFalse((self.q / 'adhoc' / 'adhoc-x-1.json').exists())

    def test_unknown_id_404_names_task_and_queue(self):
        r = self.archive('adhoc', 'zz-absent-9')
        self.assertEqual(r.status_code, 404)
        err = r.get_json()['error']
        self.assertIn('zz-absent-9', err)
        self.assertIn("queue 'adhoc'", err)

    def test_live_claim_in_review_is_refused_and_file_stays(self):
        self.put('review', 'rev-1')
        now = datetime.now(timezone.utc).isoformat()
        (self.inst / 'inst-a.json').write_text(json.dumps({'instanceId': 'inst-a', 'status': 'working', 'currentTaskId': 'rev-1', 'lastHeartbeat': now}))
        r = self.archive('review', 'rev-1')
        self.assertEqual(r.status_code, 409, r.get_data(as_text=True))
        self.assertEqual(r.get_json()['holdingLane'], 'inst-a')
        self.assertTrue((self.q / 'review' / 'rev-1.json').exists())

    def test_dependent_is_listed_and_its_file_does_not_move(self):
        self.put('adhoc', 'adhoc-a-2')
        self.put('adhoc', 'adhoc-b-2', dependsOn=['adhoc-a-2'])
        r = self.archive('adhoc', 'adhoc-a-2')
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self.assertEqual(r.get_json()['dependents'], ['adhoc-b-2'])
        self.assertTrue((self.q / 'adhoc' / 'adhoc-b-2.json').exists())


if __name__ == '__main__':
    unittest.main()
