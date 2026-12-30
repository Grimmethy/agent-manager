"""An automatic merge verdict for a build whose task asks for a reader is stored as a hold; a person's verdict is not touched.

Run: python -m unittest python.dashboard.test_branch_verdict_reader_hold -v   (from the repo root)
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

    def test_a_person_may_still_merge(self):
        self.task(ASKS)
        self.assertEqual(self.stored('merge', 'worker'), 'hold')
        self.assertEqual(self.stored('merge', 'chat'), 'merge')
        bv.record_owner_merge_verdict(self.q, BRANCH, SHA)

    def test_an_automatic_verdict_does_not_replace_the_reader_merge_with_a_hold(self):
        self.task(ASKS)
        self.stored('merge', 'chat')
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
