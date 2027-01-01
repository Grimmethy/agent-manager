'''Tests for retire_as_superseded over a temporary queue folder (HUB0501 2/4).

Run: .venv/bin/python -m unittest python.tests.test_retire_superseded -v
'''
import json
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).parent.parent / 'dashboard'))

from retire_superseded import LOCK_NAME, REFUSED_LOG, retire_as_superseded  # noqa: E402

ACTOR = 'tester'
ARCHIVE = 'done/_archived_no_action'
DATED = 'done/_archived/2026-11'
MERGED_AT = '2026-12-01T00:00:00+00:00'


def _rec(status='blocked', **extra):
    rec = {'title': 'stuck task', 'status': status}
    rec.update(extra)
    return rec


def _done(branch=None, merged=True):
    rec = {'title': 'done task', 'status': 'done'}
    if branch is not None:
        rec['stacked'] = {'branch': branch}
    if merged:
        rec['mergedAt'] = MERGED_AT
    return rec


class QueueCase(unittest.TestCase):
    def setUp(self):
        self._tmp = TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.q = Path(self._tmp.name) / 'queue'
        self.q.mkdir()
        self.put('blocked', 'HUB0501', _rec())
        self.put('done', 'HUB0400', _done())

    def put(self, folder, task_id, record):
        path = self.q / folder / f'{task_id}.json'
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(record), encoding='utf-8')
        return path

    def read(self, folder, task_id):
        return json.loads((self.q / folder / f'{task_id}.json').read_text(encoding='utf-8'))

    def exists(self, folder, task_id):
        return (self.q / folder / f'{task_id}.json').is_file()

    def snapshot(self):
        return {str(p.relative_to(self.q)): p.read_bytes()
                for p in self.q.rglob('*') if p.is_file() and p.name != LOCK_NAME}

    def retire(self, task_id='HUB0501', replacement='HUB0400'):
        return retire_as_superseded(self.q, task_id, replacement, ACTOR)

    def assert_refused(self, task_id, replacement, reason_part):
        before = self.snapshot()
        result = self.retire(task_id, replacement)
        self.assertFalse(result['ok'])
        self.assertIn(reason_part, result['error'])
        after = self.snapshot()
        log_before = before.pop(REFUSED_LOG, b'')
        log_after = after.pop(REFUSED_LOG, b'')
        self.assertEqual(after, before)
        self.assertTrue(log_after.startswith(log_before))
        new_lines = log_after[len(log_before):].decode('utf-8').splitlines()
        self.assertEqual(len(new_lines), 1)
        line = json.loads(new_lines[0])
        self.assertEqual(set(line), {'type', 'task_id', 'reason', 'ts'})
        self.assertEqual(line['type'], 'retire_refused')
        self.assertEqual(line['task_id'], task_id)
        self.assertEqual(line['reason'], result['error'])


class TestSuccess(QueueCase):
    def test_blocked_task_moves_to_archived_no_action(self):
        result = self.retire()
        self.assertEqual(result, {'ok': True, 'task_id': 'HUB0501', 'replacement': 'HUB0400'})
        self.assertFalse(self.exists('blocked', 'HUB0501'))
        moved = self.read(ARCHIVE, 'HUB0501')
        self.assertEqual(moved['status'], 'superseded')
        self.assertEqual(moved['superseded_by'], 'HUB0400')
        self.assertEqual(moved['terminalDisposition'], 'superseded')
        self.assertEqual(moved['title'], 'stuck task')
        self.assertEqual(len(moved['history']), 1)
        event = moved['history'][0]
        self.assertEqual(set(event), {'stage', 'type', 'actor', 'from_state', 'replacement', 'at', 'ts'})
        self.assertEqual(event['stage'], 'retired_superseded')
        self.assertEqual(event['type'], 'retired_superseded')
        self.assertEqual(event['actor'], ACTOR)
        self.assertEqual(event['from_state'], 'blocked')
        self.assertEqual(event['replacement'], 'HUB0400')

    def test_needs_clarification_task_is_retirable(self):
        (self.q / 'blocked' / 'HUB0501.json').unlink()
        self.put('needs-clarification', 'HUB0501', _rec('needs-clarification'))
        self.assertTrue(self.retire()['ok'])
        self.assertFalse(self.exists('needs-clarification', 'HUB0501'))
        moved = self.read(ARCHIVE, 'HUB0501')
        self.assertEqual(moved['status'], 'superseded')
        self.assertEqual(moved['history'][0]['from_state'], 'needs-clarification')

    def test_existing_history_is_kept_and_event_appended(self):
        (self.q / 'blocked' / 'HUB0501.json').unlink()
        self.put('blocked', 'HUB0501', _rec(history=[{'stage': 'blocked', 'at': 'x'}]))
        self.assertTrue(self.retire()['ok'])
        moved = self.read(ARCHIVE, 'HUB0501')
        self.assertEqual([e.get('stage') for e in moved['history']], ['blocked', 'retired_superseded'])

    def test_replacement_branch_of_merged_done_task_accepted(self):
        self.put('done', 'HUB0410', _done(branch='agent/fix-x'))
        result = self.retire(replacement='agent/fix-x')
        self.assertTrue(result['ok'])
        self.assertEqual(self.read(ARCHIVE, 'HUB0501')['superseded_by'], 'agent/fix-x')

    def test_replacement_archived_in_dated_bucket_accepted(self):
        (self.q / 'done' / 'HUB0400.json').unlink()
        self.put(DATED, 'HUB0400', _done())
        self.assertTrue(self.retire()['ok'])
        self.assertEqual(self.read(ARCHIVE, 'HUB0501')['superseded_by'], 'HUB0400')

    def test_branch_of_merged_task_in_dated_bucket_accepted(self):
        self.put(DATED, 'HUB0410', _done(branch='agent/old-fix'))
        result = self.retire(replacement='agent/old-fix')
        self.assertTrue(result['ok'])
        self.assertEqual(self.read(ARCHIVE, 'HUB0501')['superseded_by'], 'agent/old-fix')

    def test_replacement_is_stripped_before_use(self):
        result = self.retire(replacement='  HUB0400  ')
        self.assertEqual(result['replacement'], 'HUB0400')
        self.assertEqual(self.read(ARCHIVE, 'HUB0501')['superseded_by'], 'HUB0400')

    def test_near_id_file_left_byte_identical(self):
        self.put('blocked', 'HUB05011', _rec(title='near id'))
        before = (self.q / 'blocked' / 'HUB05011.json').read_bytes()
        self.assertTrue(self.retire()['ok'])
        self.assertEqual((self.q / 'blocked' / 'HUB05011.json').read_bytes(), before)
        self.assertFalse(self.exists(ARCHIVE, 'HUB05011'))


class TestRefusals(QueueCase):
    def test_missing_task_refused(self):
        self.assert_refused('HUB0999', 'HUB0400', 'not in needs-clarification or blocked')

    def test_prefix_of_existing_id_refused(self):
        self.assert_refused('HUB050', 'HUB0400', 'not in needs-clarification or blocked')

    def test_task_in_done_refused(self):
        self.put('done', 'HUB0502', _done())
        self.assert_refused('HUB0502', 'HUB0400', 'not in needs-clarification or blocked')

    def test_task_in_active_state_refused(self):
        self.put('review', 'HUB0503', _rec('review'))
        self.assert_refused('HUB0503', 'HUB0400', 'not in needs-clarification or blocked')

    def test_task_in_both_retirable_states_refused(self):
        self.put('needs-clarification', 'HUB0501', _rec('needs-clarification'))
        self.assert_refused('HUB0501', 'HUB0400', 'more than one retirable state')

    def test_replacement_unknown_refused(self):
        self.assert_refused('HUB0501', 'HUB9999', 'is not a done task id')

    def test_replacement_still_active_refused(self):
        self.put('blocked', 'HUB0777', _rec())
        self.assert_refused('HUB0501', 'HUB0777', 'is not a done task id')

    def test_branch_without_merged_at_refused(self):
        self.put('done', 'HUB0410', _done(branch='agent/unmerged', merged=False))
        self.assert_refused('HUB0501', 'agent/unmerged', 'merged done task')

    def test_empty_replacement_refused(self):
        for replacement in ('', '   ', None):
            with self.subTest(replacement=replacement):
                self.assert_refused('HUB0501', replacement, 'non-empty task id or branch')

    def test_destination_already_exists_refused(self):
        self.put(ARCHIVE, 'HUB0501', _rec('superseded'))
        self.assert_refused('HUB0501', 'HUB0400', 'already exists')

    def test_invalid_task_id_refused(self):
        self.assert_refused('HUB0501/../x', 'HUB0400', 'not a valid task id')

    def test_corrupt_source_refused_and_untouched(self):
        (self.q / 'blocked' / 'HUB0501.json').write_bytes(b'{not json')
        self.assert_refused('HUB0501', 'HUB0400', 'unreadable or not an object')

    def test_non_object_source_refused_and_untouched(self):
        (self.q / 'blocked' / 'HUB0501.json').write_bytes(b'[]')
        self.assert_refused('HUB0501', 'HUB0400', 'unreadable or not an object')

    def test_history_not_list_refused(self):
        (self.q / 'blocked' / 'HUB0501.json').unlink()
        self.put('blocked', 'HUB0501', _rec(history='oops'))
        self.assert_refused('HUB0501', 'HUB0400', 'history that is not a list')


class TestMissingQueue(unittest.TestCase):
    def test_missing_queue_folder_refused_and_not_created(self):
        with TemporaryDirectory() as tmp:
            q = Path(tmp) / 'missing'
            result = retire_as_superseded(q, 'HUB0501', 'HUB0400', ACTOR)
            self.assertFalse(result['ok'])
            self.assertFalse(q.exists())


if __name__ == '__main__':
    unittest.main()
