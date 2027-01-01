'''Tests for POST /tasks/<id>/retire-superseded (HUB0501 2/4), against a temporary queue folder.

Run: .venv/bin/python -m unittest python.tests.test_retire_superseded_route -v
'''
import json
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent.parent / 'dashboard'))

from flask import Flask  # noqa: E402
from werkzeug.exceptions import NotFound  # noqa: E402
import routes.task as task_routes  # noqa: E402
from retire_superseded import LOCK_NAME, REFUSED_LOG  # noqa: E402

ARCHIVE = 'done/_archived_no_action'


class RetireRouteTests(unittest.TestCase):
    def setUp(self):
        self._tmp = TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.q = Path(self._tmp.name) / 'queue'
        self.put('blocked', 'HUB0501', {'title': 'stuck task', 'status': 'blocked'})
        self.put('done', 'HUB0400', {'title': 'done', 'status': 'done', 'mergedAt': '2026-12-01T00:00:00+00:00'})
        app = Flask(__name__)
        app.register_blueprint(task_routes.task_bp)
        app.testing = True
        self.client = app.test_client()
        patcher = mock.patch.object(task_routes, '_qdir_for_request', return_value=(self.q, None))
        self.qdir_mock = patcher.start()
        self.addCleanup(patcher.stop)

    def put(self, folder, task_id, record):
        path = self.q / folder / f'{task_id}.json'
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(record), encoding='utf-8')

    def snapshot(self):
        if not self.q.exists():
            return {}
        return {str(p.relative_to(self.q)): p.read_bytes()
                for p in self.q.rglob('*') if p.is_file() and p.name != LOCK_NAME}

    def post(self, task_id='HUB0501', **kwargs):
        return self.client.post(f'/tasks/{task_id}/retire-superseded', **kwargs)

    def test_success_answers_200_and_moves_record(self):
        resp = self.post(json={'replacement': 'HUB0400'})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json(), {'ok': True, 'task_id': 'HUB0501', 'replacement': 'HUB0400'})
        self.assertFalse((self.q / 'blocked' / 'HUB0501.json').exists())
        moved = json.loads((self.q / ARCHIVE / 'HUB0501.json').read_text(encoding='utf-8'))
        self.assertEqual(moved['status'], 'superseded')
        self.assertEqual(moved['superseded_by'], 'HUB0400')

    def test_missing_replacement_400_and_writes_nothing(self):
        before = self.snapshot()
        resp = self.post(json={})
        self.assertEqual(resp.status_code, 400)
        self.assertFalse(resp.get_json()['ok'])
        self.assertEqual(self.snapshot(), before)

    def test_blank_replacement_400_and_writes_nothing(self):
        before = self.snapshot()
        resp = self.post(json={'replacement': '   '})
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(self.snapshot(), before)

    def test_non_string_replacement_400_and_writes_nothing(self):
        before = self.snapshot()
        resp = self.post(json={'replacement': 7})
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(self.snapshot(), before)

    def test_list_body_400_and_writes_nothing(self):
        before = self.snapshot()
        resp = self.post(json=['HUB0400'])
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(self.snapshot(), before)

    def test_string_body_400_and_writes_nothing(self):
        before = self.snapshot()
        resp = self.post(data=json.dumps('HUB0400'), content_type='application/json')
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(self.snapshot(), before)

    def test_no_body_400_and_writes_nothing(self):
        before = self.snapshot()
        resp = self.post()
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(self.snapshot(), before)

    def test_refused_retire_400_and_record_stays(self):
        resp = self.post(json={'replacement': 'HUB9999'})
        self.assertEqual(resp.status_code, 400)
        body = resp.get_json()
        self.assertFalse(body['ok'])
        self.assertIn('is not a done task id', body['error'])
        self.assertTrue((self.q / 'blocked' / 'HUB0501.json').is_file())
        self.assertFalse((self.q / ARCHIVE / 'HUB0501.json').exists())
        line = json.loads((self.q / REFUSED_LOG).read_text(encoding='utf-8').splitlines()[-1])
        self.assertEqual(line['type'], 'retire_refused')
        self.assertEqual(line['task_id'], 'HUB0501')

    def test_unknown_project_404_and_writes_nothing(self):
        self.qdir_mock.side_effect = NotFound()
        before = self.snapshot()
        resp = self.post(json={'replacement': 'HUB0400'})
        self.assertEqual(resp.status_code, 404)
        self.assertEqual(self.snapshot(), before)


if __name__ == '__main__':
    unittest.main()
