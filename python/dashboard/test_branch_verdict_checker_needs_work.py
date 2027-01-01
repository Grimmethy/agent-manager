"""The tests-and-conflict-only check never replaces the merge-ready checker's needs-work on the same commit."""
import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import branch_verdicts as bv

CHECKER = 'Merge-ready checker worker (deterministic): needs work: the review is not a real review'
TESTS_ONLY = 'Automated check (touched tests and conflict check only; the whole suite was not run): 3 touched test(s) ran with 0 failure(s)'
NEEDS_WORK_MERGE = 'Needs-Work worker (merge decision): the trial merge is clean'
BRANCH, SHA, NEW_SHA = 'agent/t-1', 'a' * 40, 'b' * 40


class CheckerNeedsWork(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.q = os.path.join(tmp.name, 'queue')
        os.makedirs(self.q)
        env = mock.patch.dict(os.environ, {'HOME': tmp.name})
        env.start()
        self.addCleanup(env.stop)

    def put(self, verdict, reason, source='worker', sha=SHA):
        return bv.record_verdict(self.q, BRANCH, sha, verdict, [reason], source)

    def standing(self, sha=SHA):
        return bv.load_verdicts(self.q)[BRANCH][sha]

    def test_tests_only_merge_does_not_replace_it(self):
        before, _ = self.put('needs-work', CHECKER)
        record, written = self.put('merge', TESTS_ONLY)
        self.assertFalse(written)
        self.assertEqual(record['verdict'], 'needs-work')
        self.assertEqual(self.standing(), before)

    def test_nor_by_way_of_its_own_needs_work_or_hold(self):
        self.put('needs-work', CHECKER)
        for verdict in ('needs-work', 'hold'):
            self.assertFalse(self.put(verdict, TESTS_ONLY)[1])
        self.assertFalse(self.put('merge', TESTS_ONLY)[1])

    def test_a_row_written_before_the_rule_is_covered(self):
        bv.save_verdicts(self.q, {BRANCH: {SHA: {'verdict': 'needs-work', 'source': 'worker', 'reasons': [CHECKER], 'verifiedAt': '2026-12-01T00:00:00Z'}}})
        self.assertFalse(self.put('merge', TESTS_ONLY)[1])

    def test_a_new_head_starts_fresh(self):
        self.put('needs-work', CHECKER)
        self.assertTrue(self.put('merge', TESTS_ONLY, sha=NEW_SHA)[1])

    def test_others_may_still_replace_it(self):
        for source, reason in (('worker', NEEDS_WORK_MERGE), ('worker', CHECKER), ('chat', 'read: fine'), ('manual', 'owner')):
            bv.save_verdicts(self.q, {})
            self.put('needs-work', CHECKER)
            self.assertTrue(self.put('merge', reason, source)[1], reason)

    def test_a_discard_is_let_through(self):
        self.put('needs-work', CHECKER)
        self.assertTrue(self.put('discard', TESTS_ONLY)[1])

    def test_it_still_replaces_its_own_needs_work(self):
        self.put('needs-work', TESTS_ONLY)
        self.assertTrue(self.put('merge', TESTS_ONLY)[1])


if __name__ == '__main__':
    unittest.main()
