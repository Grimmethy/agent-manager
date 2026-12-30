'''Tests for retire_as_superseded (HUB0501 1/4).

Run: .venv/bin/python -m unittest python.tests.test_retire_superseded -v
'''
import json
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).parent.parent / 'dashboard'))

from retire_superseded import retire_as_superseded  # noqa: E402

ACTOR = 'tester'
ACTIVE_STATES = ('needs-clarification', 'blocked', 'done')


def _rec(status='blocked', **extra):
    rec = {'title': 'stuck task', 'status': status}
    rec.update(extra)
    return rec


def _base_store():
    return {
        'needs-clarification': {},
        'blocked': {'HUB0501': _rec()},
        'done': {'HUB0400': _rec('done')},
        'archived': {},
        'history': [],
    }


class RetireBase(unittest.TestCase):
    def setUp(self):
        self._tmp = TemporaryDirectory()
        self.store = Path(self._tmp.name) / 'tasks.json'

    def tearDown(self):
        self._tmp.cleanup()

    def _write(self, data):
        self.store.write_text(json.dumps(data), encoding='utf-8')

    def _read(self):
        return json.loads(self.store.read_text(encoding='utf-8'))

    def _retire(self, task_id='HUB0501', replacement='HUB0400'):
        return retire_as_superseded(self.store, task_id, replacement, ACTOR)


class TestSuccess(RetireBase):
    def test_exact_record_moves_to_archived(self):
        self._write(_base_store())
        result = self._retire()
        self.assertTrue(result['ok'])
        after = self._read()
        self.assertNotIn('HUB0501', after['blocked'])
        moved = after['archived']['HUB0501']
        self.assertEqual(moved['status'], 'superseded')
        self.assertEqual(moved['superseded_by'], 'HUB0400')
        self.assertEqual(moved['title'], 'stuck task')
        event = after['history'][-1]
        self.assertEqual(event['type'], 'retired_superseded')
        self.assertEqual(set(event), {'type', 'actor', 'from_state', 'replacement', 'ts'})
        self.assertEqual(event['actor'], ACTOR)
        self.assertEqual(event['from_state'], 'blocked')
        self.assertEqual(event['replacement'], 'HUB0400')

    def test_needs_clarification_task_is_retirable(self):
        data = _base_store()
        data['blocked'] = {}
        data['needs-clarification'] = {'HUB0501': _rec('needs-clarification')}
        self._write(data)
        self.assertTrue(self._retire()['ok'])
        after = self._read()
        self.assertEqual(after['archived']['HUB0501']['status'], 'superseded')
        self.assertEqual(after['history'][-1]['from_state'], 'needs-clarification')

    def test_near_id_record_left_byte_identical(self):
        data = _base_store()
        data['blocked']['HUB05011'] = _rec(title='near id')
        self._write(data)
        before_near = json.loads(json.dumps(data['blocked']['HUB05011']))
        self.assertTrue(self._retire()['ok'])
        after = self._read()
        self.assertEqual(after['blocked']['HUB05011'], before_near)
        self.assertNotIn('HUB05011', after['archived'])


class TestRefusals(RetireBase):
    def _assert_refused_once(self, before, result):
        self.assertFalse(result['ok'])
        after = self._read()
        self.assertEqual(after['archived'], before['archived'])
        for state in ACTIVE_STATES:
            self.assertEqual(after.get(state, {}), before.get(state, {}))
        new_events = after['history'][len(before['history']):]
        self.assertEqual(len(new_events), 1)
        self.assertEqual(new_events[0]['type'], 'retire_refused')
        self.assertEqual(set(new_events[0]), {'type', 'reason', 'ts'})

    def _run_refused(self, data, task_id='HUB0501', replacement='HUB0400'):
        self._write(data)
        before = self._read()
        result = retire_as_superseded(self.store, task_id, replacement, ACTOR)
        self._assert_refused_once(before, result)

    def test_missing_task_refused(self):
        data = _base_store()
        data['blocked'] = {}
        self._run_refused(data)

    def test_prefix_of_existing_id_refused(self):
        self._run_refused(_base_store(), task_id='HUB050')

    def test_task_in_done_refused(self):
        data = _base_store()
        data['blocked'] = {}
        data['done']['HUB0501'] = _rec('done')
        self._run_refused(data)

    def test_replacement_missing_refused(self):
        self._run_refused(_base_store(), replacement='HUB9999')

    def test_replacement_not_done_refused(self):
        data = _base_store()
        data['blocked']['HUB0777'] = _rec()
        self._run_refused(data, replacement='HUB0777')

    def test_empty_replacement_refused(self):
        for replacement in ('', '   '):
            with self.subTest(replacement=replacement):
                self._run_refused(_base_store(), replacement=replacement)


class TestUnreadableStore(RetireBase):
    def test_corrupt_store_refused_and_untouched(self):
        self.store.write_bytes(b'{not json')
        before = self.store.read_bytes()
        result = self._retire()
        self.assertFalse(result['ok'])
        self.assertEqual(self.store.read_bytes(), before)

    def test_non_object_store_refused_and_untouched(self):
        self.store.write_bytes(b'[]')
        before = self.store.read_bytes()
        result = self._retire()
        self.assertFalse(result['ok'])
        self.assertEqual(self.store.read_bytes(), before)

    def test_missing_store_refused_and_not_created(self):
        result = self._retire()
        self.assertFalse(result['ok'])
        self.assertFalse(self.store.exists())


if __name__ == '__main__':
    unittest.main()
