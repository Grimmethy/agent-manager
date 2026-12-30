"""A hold that waits for a reader leaves a news note for the chats; other holds and verdicts do not.

Run: python -m unittest python.dashboard.test_branch_verdict_reader_note -v   (from the repo root)
"""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import branch_verdicts as bv  # noqa: E402

BRANCH = 'agent/adhoc-some-task-1798518925782'
WAITS = 'Held by the operator: waits for a fresh second reader before it may merge'


class ReaderNote(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.q = Path(tmp.name) / 'queue'
        self.q.mkdir()
        self.news = Path(tmp.name) / '.local/state/agent-manager/chat-handoff/news'
        self.news.parent.mkdir(parents=True)
        env = mock.patch.dict(os.environ, {'HOME': tmp.name, 'AGENT_MANAGER_QUEUE_EVENTS': 'off'})
        env.start()
        self.addCleanup(env.stop)

    def record(self, verdict, reason, sha='a' * 40, branch=BRANCH):
        bv.record_verdict(self.q, branch, sha, verdict, [reason], 'chat')

    def names(self):
        return sorted(p.name for p in self.news.iterdir()) if self.news.is_dir() else []

    def test_a_hold_that_waits_for_a_reader_leaves_one_note(self):
        self.record('hold', WAITS)
        self.assertEqual(self.names(), ['reader-wanted-1798518925782-aaaaaaaa.md'])
        first = (self.news / self.names()[0]).read_text().splitlines()[0]
        self.assertEqual(first, 'a build is ready to read: 1798518925782')

    def test_a_made_up_head_leaves_no_note(self):
        # Other tests hold 'agent/t1' at 'sha-A' without setting HOME: that must not wake a reader round.
        self.record('hold', WAITS, sha='sha-A', branch='agent/t1')
        self.assertEqual(self.names(), [])

    def test_a_build_on_a_branch_without_a_task_number_still_leaves_a_note(self):
        self.record('hold', WAITS, branch='agent/arch-review-ac-180')
        self.assertEqual(self.names(), ['reader-wanted-agent-arch-review-ac-180-aaaaaaaa.md'])

    def test_waits_for_a_reading_counts(self):
        self.record('hold', 'Merge code: waits for a reading by the operator and a second reader before it merges.')
        self.assertEqual(len(self.names()), 1)

    def test_a_repaired_build_held_again_leaves_a_second_note(self):
        self.record('hold', WAITS)
        self.record('hold', WAITS, sha='d' * 40)
        self.record('hold', WAITS, sha='d' * 40)
        self.assertEqual(self.names(), ['reader-wanted-1798518925782-aaaaaaaa.md', 'reader-wanted-1798518925782-dddddddd.md'])

    def test_the_other_stored_wordings_count(self):
        for i, reason in enumerate(['Safety-check code: the operator compares this build and a second reader reads it before it merges.',
                                    'Merge-check code: waits for a short fresh read of the repair commit',
                                    'Held only while the operator replays it and a second reader checks it']):
            self.record('hold', reason, sha=str(i) * 40)
        self.assertEqual(len(self.names()), 3)

    def test_a_failed_rename_leaves_no_hidden_file(self):
        self.news.mkdir()
        (self.news / 'reader-wanted-1798518925782-aaaaaaaa.md').mkdir()
        self.record('hold', WAITS)
        self.assertEqual(self.names(), ['reader-wanted-1798518925782-aaaaaaaa.md'])
        self.assertEqual(bv.load_verdicts(self.q)[BRANCH]['a' * 40]['verdict'], 'hold')

    def test_other_holds_and_verdicts_leave_no_note(self):
        self.record('hold', 'Replaced by 1798577450615: an independent reader found the exemption too loose. Never merge.')
        self.record('needs-work', 'waits for a second reader', sha='b' * 40)
        self.record('hold', 'held on purpose until the next release', sha='c' * 40)
        self.record('hold', 'This no longer waits for a second reader; held on purpose.', sha='e' * 40)
        self.record('hold', 'Replaced by 1798496830784; waits for a second reader no more', sha='f' * 40)
        self.assertEqual(self.names(), [])

    def test_no_handoff_folder_means_no_note_and_the_hold_is_stored(self):
        self.news.parent.rmdir()
        self.record('hold', WAITS)
        self.assertFalse(self.news.parent.exists())
        self.assertEqual(bv.load_verdicts(self.q)[BRANCH]['a' * 40]['verdict'], 'hold')


if __name__ == '__main__':
    unittest.main()
