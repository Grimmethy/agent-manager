import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import branch_verdicts as bv  # noqa: E402
from branch_verdicts import VerdictSupersedeRefused, READER_HOLD_REASON  # noqa: E402

TASK_ID = 'adhoc-reader-test-1798600000000'
BRANCH = 'agent/' + TASK_ID
SHA = 'a' * 40
HOLD_TEXT = 'Build the thing.' + chr(10) + 'HOLD AND SECOND READER before it merges.'


class ReaderHoldTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        env = mock.patch.dict(os.environ, {'HOME': tmp.name, 'AGENT_MANAGER_QUEUE_EVENTS': 'off'})
        env.start()
        self.addCleanup(env.stop)
        self.qdir = Path(tmp.name) / 'queue'
        (self.qdir / 'pending').mkdir(parents=True)

    def task(self, raw_text):
        (self.qdir / 'pending' / (TASK_ID + '.json')).write_text(json.dumps({'id': TASK_ID, 'rawText': raw_text}), encoding='utf-8')

    def post(self, verdict, source, reasons=None):
        return bv.record_verdict(self.qdir, BRANCH, SHA, verdict, ['checks passed'] if reasons is None else reasons, source)

    def stored(self):
        return (bv.load_verdicts(self.qdir).get(BRANCH) or {}).get(SHA)

    def test_automatic_merge_on_line_start_hold_is_stored_as_hold(self):
        self.task(HOLD_TEXT)
        record, written = self.post('merge', 'worker')
        self.assertTrue(written)
        self.assertEqual(self.stored()['verdict'], 'hold')
        self.assertEqual(self.stored()['reasons'][0], READER_HOLD_REASON)
        self.assertIn('checks passed', self.stored()['reasons'])
        self.assertFalse(self.stored()['owner_decision'])

    def test_needs_a_reader_at_sentence_start_is_stored_as_hold(self):
        self.task('Ship it. NEEDS A READER first.')
        self.post('merge', 'deterministic')
        self.assertEqual(self.stored()['verdict'], 'hold')

    def test_quoted_mid_sentence_mention_is_not_a_hold(self):
        self.task('The old note said "HOLD AND SECOND READER" and is gone.')
        self.post('merge', 'worker')
        self.assertEqual(self.stored()['verdict'], 'merge')

    def test_person_merge_passes_through(self):
        self.task(HOLD_TEXT)
        self.post('merge', 'manual')
        self.assertEqual(self.stored()['verdict'], 'merge')
        self.assertEqual(self.stored()['reasons'], ['checks passed'])

    def test_owner_flagged_build_refuses_automatic_merge(self):
        self.task(HOLD_TEXT)
        self.post('hold', 'manual', ['owner says wait'])
        self.assertTrue(self.stored()['owner_decision'])
        with self.assertRaises(VerdictSupersedeRefused):
            self.post('merge', 'worker')
        self.assertTrue(self.stored()['owner_decision'])

    def test_standing_automatic_hold_keeps_its_reasons(self):
        self.task(HOLD_TEXT)
        self.post('merge', 'worker')
        first = dict(self.stored())
        record, written = self.post('merge', 'worker', ['checks passed again'])
        self.assertFalse(written)
        self.assertEqual(self.stored(), first)
        self.assertIn(READER_HOLD_REASON, self.stored()['reasons'])
        self.assertNotIn('checks passed again', self.stored()['reasons'])

    def test_unreadable_task_record_stores_sent_verdict_and_warns(self):
        (self.qdir / 'pending' / (TASK_ID + '.json')).write_text('{not json', encoding='utf-8')
        with self.assertLogs('branch_verdicts', level='WARNING') as logs:
            record, written = self.post('merge', 'worker')
        self.assertTrue(written)
        self.assertEqual(self.stored()['verdict'], 'merge')
        self.assertTrue(any('reader check skipped' in line for line in logs.output))
        self.assertFalse(any('HOLD' in line for line in logs.output))


if __name__ == '__main__':
    unittest.main()
