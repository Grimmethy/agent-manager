import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import branch_verdicts as bv  # noqa: E402
from verdict_store import load_verdicts  # noqa: E402

BRANCH = 'agent/example-branch'
SHA = 'a' * 40
OLD_SHA = 'b' * 40


class OwnerDecisionTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.queue_dir = self._tmp.name

    def tearDown(self):
        self._tmp.cleanup()

    def _stored(self, sha=SHA):
        return (load_verdicts(self.queue_dir).get(BRANCH) or {}).get(sha)

    def test_human_non_merge_verdicts_set_owner_decision(self):
        for source in ('chat', 'manual'):
            for verdict in ('hold', 'needs-work', 'discard'):
                with self.subTest(source=source, verdict=verdict):
                    bv.record_verdict(self.queue_dir, BRANCH, SHA, verdict, ['why'], source)
                    self.assertIs(self._stored()['owner_decision'], True)

    def test_agent_source_is_not_owner_decision(self):
        bv.record_verdict(self.queue_dir, BRANCH, SHA, 'hold', ['owner said so'], 'deterministic')
        self.assertIs(self._stored()['owner_decision'], False)

    def test_reason_text_does_not_set_owner_decision(self):
        bv.record_verdict(self.queue_dir, BRANCH, SHA, 'hold', ['owner clicked hold'], 'deterministic')
        self.assertIs(self._stored()['owner_decision'], False)

    def test_mark_owner_hold_flags_matching_hold(self):
        bv.record_verdict(self.queue_dir, BRANCH, SHA, 'hold', ['wait'], 'deterministic')
        self.assertTrue(bv.mark_owner_hold(self.queue_dir, BRANCH, SHA))
        self.assertIs(self._stored()['owner_decision'], True)

    def test_mark_owner_hold_no_entry_creates_nothing(self):
        self.assertFalse(bv.mark_owner_hold(self.queue_dir, BRANCH, SHA))
        self.assertEqual(load_verdicts(self.queue_dir), {})

    def test_mark_owner_hold_non_hold_returns_false(self):
        bv.record_verdict(self.queue_dir, BRANCH, SHA, 'needs-work', ['fix'], 'deterministic')
        self.assertFalse(bv.mark_owner_hold(self.queue_dir, BRANCH, SHA))
        self.assertFalse((self._stored() or {}).get('owner_decision'))

    def test_mark_owner_hold_stale_sha_returns_false(self):
        bv.record_verdict(self.queue_dir, BRANCH, OLD_SHA, 'hold', ['wait'], 'deterministic')
        self.assertFalse(bv.mark_owner_hold(self.queue_dir, BRANCH, SHA))
        self.assertFalse((self._stored(OLD_SHA) or {}).get('owner_decision'))

    def test_human_sources_unchanged(self):
        self.assertEqual(bv.HUMAN_SOURCES, ('chat', 'manual'))


if __name__ == '__main__':
    unittest.main()
