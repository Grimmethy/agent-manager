'''Tests for the Needs Clarification dedup rule (in-memory synthetic rows only).

Run with: python3 -I python/dashboard/tests/test_needs_clarification_dedup.py
'''
import copy
import sys
import unittest
from pathlib import Path

_DASHBOARD = Path(__file__).resolve().parents[1]
if str(_DASHBOARD) not in sys.path:
    sys.path.insert(0, str(_DASHBOARD))

from needs_clarification_dedup import dedup_needs_clarification  # noqa: E402


def row(rid, task_id, text, project='p1'):
    return {'id': rid, 'task_id': task_id, 'project': project, 'openQuestions': text}


class DedupTests(unittest.TestCase):
    def test_same_task_same_text_collapses(self):
        out = dedup_needs_clarification([row('a', 'T1', 'Use v2?'), row('b', 'T1', 'Use v2?')])
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0]['id'], 'a')
        self.assertEqual(out[0]['hiddenRepeats'], 1)
        self.assertEqual(out[0]['suppressedRowIds'], ['b'])

    def test_same_text_different_tasks_keeps_both(self):
        out = dedup_needs_clarification([row('a', 'T1', 'Use v2?'), row('b', 'T2', 'Use v2?')])
        self.assertEqual(len(out), 2)
        self.assertEqual([r['hiddenRepeats'] for r in out], [0, 0])

    def test_reraised_after_first_removed_is_kept(self):
        out = dedup_needs_clarification([row('b', 'T1', 'Use v2?')])
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0]['hiddenRepeats'], 0)

    def test_no_state_across_calls(self):
        dedup_needs_clarification([row('a', 'T1', 'Use v2?')])
        out = dedup_needs_clarification([row('b', 'T1', 'Use v2?')])
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0]['hiddenRepeats'], 0)

    def test_should_we_not_migrate_both_kept(self):
        out = dedup_needs_clarification([
            row('a', 'T1', 'Should we migrate?'),
            row('b', 'T1', 'Should we NOT migrate?'),
        ])
        self.assertEqual(len(out), 2)
        self.assertEqual([r['hiddenRepeats'] for r in out], [0, 0])

    def test_use_v2_v3_both_kept(self):
        out = dedup_needs_clarification([row('a', 'T1', 'Use v2?'), row('b', 'T1', 'Use v3?')])
        self.assertEqual(len(out), 2)
        self.assertEqual([r['hiddenRepeats'] for r in out], [0, 0])

    def test_missing_openquestions_kept(self):
        rows = [
            {'id': 'a', 'task_id': 'T1', 'project': 'p1'},
            {'id': 'b', 'task_id': 'T1', 'project': 'p1', 'openQuestions': None},
            {'id': 'c', 'task_id': 'T1', 'project': 'p1', 'openQuestions': ''},
            {'id': 'd', 'task_id': 'T1', 'project': 'p1', 'openQuestions': '   '},
        ]
        out = dedup_needs_clarification(rows)
        self.assertEqual([r['id'] for r in out], ['a', 'b', 'c', 'd'])

    def test_missing_task_id_kept(self):
        rows = [
            {'id': 'a', 'project': 'p1', 'openQuestions': 'Use v2?'},
            {'id': 'b', 'project': 'p1', 'openQuestions': 'Use v2?'},
        ]
        out = dedup_needs_clarification(rows)
        self.assertEqual(len(out), 2)
        self.assertEqual([r['hiddenRepeats'] for r in out], [0, 0])

    def test_positive_normalization_collapses(self):
        out = dedup_needs_clarification([row('a', 'T1', '  Use   v2?  '), row('b', 'T1', 'use v2?')])
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0]['hiddenRepeats'], 1)

    def test_punctuation_is_significant_kept(self):
        out = dedup_needs_clarification([row('a', 'T1', 'Use v2?'), row('b', 'T1', 'Use v2')])
        self.assertEqual(len(out), 2)
        self.assertEqual([r['hiddenRepeats'] for r in out], [0, 0])

    def test_inputs_not_mutated(self):
        rows = [row('a', 'T1', 'Use v2?'), row('b', 'T1', 'Use v2?')]
        before = copy.deepcopy(rows)
        dedup_needs_clarification(rows)
        self.assertEqual(rows, before)

    def test_every_kept_row_has_both_fields(self):
        out = dedup_needs_clarification([row('a', 'T1', 'Use v2?'), row('b', 'T1', 'Use v2?'), row('c', 'T2', '')])
        for r in out:
            self.assertIsInstance(r['hiddenRepeats'], int)
            self.assertIsInstance(r['suppressedRowIds'], list)


if __name__ == '__main__':
    unittest.main()
