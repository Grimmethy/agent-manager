"""A change that waits for the owner's yes stays held until the owner's own merge; a reading does not lift it.

Run: python -m unittest python.dashboard.test_branch_verdict_owner_hold -v   (from the repo root)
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
SHA, NEWER = 'a' * 40, 'b' * 40
ASKS = 'ONE PIECE.\nHOLD FOR THE OWNER\nHOLD AND SECOND READER before it merges.'


class OwnerHold(unittest.TestCase):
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

    def said(self, verdict, source, reason, sha=SHA):
        record, _ = bv.record_verdict(self.q, BRANCH, sha, verdict, [reason], source)
        return record

    def test_no_merge_but_the_owners_releases_a_task_that_names_the_owner(self):
        self.task(ASKS)
        for source, reason in (('worker', 'checks passed'), ('deterministic', 'checks passed'), ('chat', 'READER: goal checker')):
            record = self.said('merge', source, reason)
            self.assertEqual((record['verdict'], record['owner_yes_hold']), ('hold', True), source)
        bv.record_owner_merge_verdict(self.q, BRANCH, SHA)
        record = bv.load_verdicts(self.q)[BRANCH][SHA]
        self.assertEqual((record['verdict'], record['source']), ('merge', 'manual'))
        self.assertNotIn('owner_yes_hold', record)

    def test_the_owners_merge_is_not_turned_back_and_a_new_head_is_held_again(self):
        self.task('A change.')
        self.said('hold', 'chat', 'OWNER YES: it loosens a guard')
        self.said('hold', 'chat', 'OWNER YES: it loosens a guard', NEWER)
        bv.record_owner_merge_verdict(self.q, BRANCH, SHA)
        for source in ('chat', 'worker'):
            self.assertEqual(self.said('merge', source, 'READER: x')['source'], 'manual', source)
        self.assertEqual(self.said('merge', 'worker', 'checks passed', 'c' * 40)['verdict'], 'hold')

    def test_a_hold_that_says_owner_yes_outlasts_a_readers_merge_and_a_later_hold(self):
        self.task('A change.')
        held = self.said('hold', 'chat', 'OWNER YES: question 12')
        self.said('hold', 'chat', 'waits for a second reader')
        self.assertTrue(bv.load_verdicts(self.q)[BRANCH][SHA]['owner_yes_hold'])
        with self.assertRaises(bv.VerdictSupersedeRefused):
            self.said('merge', 'chat', 'READER: x')
        standing = bv.load_verdicts(self.q)[BRANCH][SHA]
        record, _ = bv.record_verdict(self.q, BRANCH, SHA, 'merge', ['READER: x'], 'chat',
                                      replaces_time=standing['verifiedAt'], supersede_reason='read')
        self.assertEqual(record['verdict'], 'hold')
        self.assertEqual(held['verdict'], 'hold')
        self.assertEqual(self.said('merge', 'worker', 'checks passed', NEWER)['verdict'], 'hold')

    def test_a_hold_written_before_this_rule_is_covered(self):
        self.task('A change.')
        old = {'verdict': 'hold', 'reasons': ['OWNER YES: question 12'], 'source': 'chat', 'verifiedAt': '2026-12-30T23:53:00Z', 'owner_decision': True}
        (self.q / 'branch-verdicts.json').write_text(json.dumps({BRANCH: {SHA: old}}))
        record, written = bv.record_verdict(self.q, BRANCH, SHA, 'merge', ['READER: x'], 'chat',
                                            replaces_time=old['verifiedAt'], supersede_reason='read')
        self.assertEqual((record['verdict'], record['reasons'], written), ('hold', old['reasons'], False))
        self.assertEqual(self.said('merge', 'worker', 'checks passed', NEWER)['verdict'], 'hold')

    def test_an_owner_only_hold_does_not_ask_for_a_reader(self):
        self.assertIsNone(bv._WAITS_FOR_READER_RE.search(bv.OWNER_HOLD_REASON))

    def test_a_mention_of_the_line_is_not_a_request(self):
        for text in ('The words HOLD FOR THE OWNER are the line.', '> HOLD FOR THE OWNER', '```\nHOLD FOR THE OWNER\n```'):
            self.assertFalse(bv._asks_for_owner(text), text)
        self.task('Fix a button. The owner said yes.')
        self.assertEqual(self.said('merge', 'worker', 'checks passed')['verdict'], 'merge')


if __name__ == '__main__':
    unittest.main()
