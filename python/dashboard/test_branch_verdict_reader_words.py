"""An automatic merge verdict for a build whose task asks for a reader is stored as a hold; a person's verdict is not touched.

Run: python -m unittest python.dashboard.test_branch_verdict_reader_words -v   (from the repo root)
"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import branch_verdicts as bv  # noqa: E402

TID = 'adhoc-some-task-1798518925782'
BRANCH = 'agent/' + TID
SHA = 'a' * 40
ASKS = 'ONE PIECE. HOLD AND SECOND READER before it merges. Apply the patch.'


class ReaderHold(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.q = Path(tmp.name) / 'queue'
        (self.q / 'done').mkdir(parents=True)
        env = mock.patch.dict(os.environ, {'HOME': tmp.name, 'AGENT_MANAGER_QUEUE_EVENTS': 'off'})
        env.start()
        self.addCleanup(env.stop)

    def task(self, text):
        (self.q / 'done' / (TID + '.json')).write_text(json.dumps({'id': TID, 'promptContext': {'rawText': text}}))

    def stored(self, verdict, source):
        record, _ = bv.record_verdict(self.q, BRANCH, SHA, verdict, ['checks passed'], source)
        return record['verdict']

    def test_an_automatic_merge_is_stored_as_a_hold(self):
        self.task(ASKS)
        for source in ('worker', 'deterministic'):
            self.assertEqual(self.stored('merge', source), 'hold', source)
        self.assertEqual(bv.load_verdicts(self.q)[BRANCH][SHA]['verdict'], 'hold')

    def said(self, verdict, source, reason):
        record, _ = bv.record_verdict(self.q, BRANCH, SHA, verdict, [reason], source)
        return record

    def test_the_reader_or_the_owner_may_still_merge(self):
        self.task(ASKS)
        self.assertEqual(self.stored('merge', 'worker'), 'hold')
        self.assertEqual(self.said('merge', 'chat', 'READER: goal checker, read and fit')['verdict'], 'merge')
        sha = 'b' * 40
        bv.record_verdict(self.q, BRANCH, sha, 'merge', ['checks passed'], 'chat')
        bv.record_owner_merge_verdict(self.q, BRANCH, sha)
        self.assertEqual(bv.load_verdicts(self.q)[BRANCH][sha]['verdict'], 'merge')

    def test_a_chat_merge_that_names_no_reader_is_held_and_the_reader_can_lift_it(self):
        self.task(ASKS)
        record = self.said('merge', 'chat', 'the build equals my patch; a second reader is not needed')
        self.assertEqual((record['verdict'], record['owner_decision'], record['reader_hold']), ('hold', False, True))
        self.assertEqual(self.stored('merge', 'worker'), 'hold')
        self.assertEqual(self.said('merge', 'chat', 'READER: goal checker')['verdict'], 'merge')

    def test_a_later_plain_chat_merge_leaves_the_readers_merge(self):
        self.task(ASKS)
        self.said('merge', 'chat', 'READER: goal checker')
        self.assertEqual(self.said('merge', 'chat', 'checks passed')['reasons'], ['READER: goal checker'])

    def test_a_needs_work_is_not_turned_into_a_hold(self):
        self.task(ASKS)
        bv.record_verdict(self.q, BRANCH, SHA, 'needs-work', ['a test fails'], 'worker')
        self.assertEqual(self.stored('merge', 'worker'), 'needs-work')

    def test_requests_in_the_words_tasks_really_use_are_held(self):
        for text in ('Needs a second reader before the merge.', 'A second reader before merge: it is a safety check.',
                     'MERGE CODE: this branch needs a hold and a second reader before it merges.',
                     'This branch is for a hold and second reader before any merge.',
                     'This is review code: flag it for a second reader before merge.',
                     'Another chat reads it before merge: it decides who is shown a job.',
                     'Held by the operator: waits for a fresh second reader before it may merge',
                     'Review: this is checker code: HOLD AND SECOND READER before merge.',
                     'It needs a replay and a second reader before the merge.',
                     'The merge waits for a replay over real refusals and a second reader, both done by the operator.',
                     'Before the merge the operator replays it on real branches and a second reader reads it.',
                     'After the push the branch waits for a second reader.'):
            self.assertTrue(bv._asks_for_reader(text), text)

    def test_reports_and_quotes_of_a_reader_are_not_requests(self):
        for text in ('A second reader found two faults in it.', 'SAW (2026-12-24, second reader of 1798118083004): it was lost.',
                     'The change is written, tested and read by a second reader: apply it.', 'P-14: no second reader.',
                     'Record a setting; do not add a second read pass.', 'The record says it needs a reader of the journal.',
                     'The line "needs a second reader before the merge" was ignored.', 'The words `HOLD AND SECOND READER` are the phrase.',
                     '> Needs a second reader before the merge.', '```\nHOLD AND SECOND READER\n```',
                     'A second reader found it before it merged.'):
            self.assertFalse(bv._asks_for_reader(text), text)

    def test_the_phrase_in_any_case_and_other_wordings_are_held(self):
        for text in ('Hold and second reader: this is merge code.', 'hold and second reader.',
                     'Do not merge until a second reader has read it.', 'A second reader before merging.',
                     'A second chat reads this before it lands.', 'An independent reader must read it before merge.',
                     'Do NOT merge without a fresh reader.', 'Another chat checks it before merge.'):
            self.assertTrue(bv._asks_for_reader(text), text)

    def test_the_hold_stays_when_the_record_goes_back_to_drafting(self):
        self.task(ASKS)
        self.assertEqual(self.stored('merge', 'worker'), 'hold')
        lane = self.q / 'drafting' / 'worker-1'
        lane.mkdir(parents=True)
        (self.q / 'done' / (TID + '.json')).rename(lane / (TID + '.json'))
        self.assertEqual(self.stored('merge', 'worker'), 'hold')
        newer, _ = bv.record_verdict(self.q, BRANCH, 'c' * 40, 'merge', ['checks passed'], 'worker')
        self.assertEqual(newer['verdict'], 'hold', 'a head first judged while its task is being redrafted')
        (lane / (TID + '.json')).unlink()
        self.assertEqual(self.stored('merge', 'worker'), 'hold', 'a standing hold stays when no record is found')
        self.assertEqual(self.said('merge', 'chat', 'READER: goal checker')['verdict'], 'merge')

    def test_other_tasks_keep_their_chat_merge(self):
        self.task('Fix the colour of a button.')
        self.assertEqual(self.stored('merge', 'chat'), 'merge')

    def test_an_automatic_verdict_does_not_replace_the_reader_merge_with_a_hold(self):
        self.task(ASKS)
        self.said('merge', 'chat', 'READER: goal checker')
        self.assertEqual(self.stored('merge', 'worker'), 'merge')

    def test_a_hold_that_stands_is_not_touched_or_lifted(self):
        self.task(ASKS)
        for source in ('worker', 'deterministic'):
            sha = source[0] * 40
            bv.record_verdict(self.q, BRANCH, sha, 'hold', ['the owner waits'], source)
            bv.mark_owner_hold(self.q, BRANCH, sha)
            with self.assertRaises(bv.VerdictSupersedeRefused):
                bv.record_verdict(self.q, BRANCH, sha, 'merge', ['checks passed'], source)
            rec = bv.load_verdicts(self.q)[BRANCH][sha]
            self.assertEqual((rec['reasons'], rec['owner_decision']), (['the owner waits'], True))
        bv.record_verdict(self.q, BRANCH, SHA, 'hold', ['waits for X'], 'worker')
        record, written = bv.record_verdict(self.q, BRANCH, SHA, 'merge', ['checks passed'], 'worker')
        self.assertEqual((record['reasons'], written), (['waits for X'], False))

    def test_other_tasks_and_other_verdicts_are_stored_as_sent(self):
        self.assertEqual(self.stored('merge', 'worker'), 'merge')
        self.task('The record says it needs a reader of the journal. A quoted "HOLD AND SECOND READER" is only a mention.')
        self.assertEqual(self.stored('merge', 'worker'), 'merge')
        self.task('NEEDS A READER.')
        self.assertEqual(self.stored('needs-work', 'worker'), 'needs-work')


if __name__ == '__main__':
    unittest.main()
