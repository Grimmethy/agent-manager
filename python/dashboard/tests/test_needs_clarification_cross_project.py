'''Tests for cross-project Needs Clarification gathering (synthetic in-memory rows only).

Run with: python3 -I python/dashboard/tests/test_needs_clarification_cross_project.py
'''
import sys
import unittest
from pathlib import Path

_DASHBOARD = Path(__file__).resolve().parents[1]
if str(_DASHBOARD) not in sys.path:
    sys.path.insert(0, str(_DASHBOARD))

from needs_clarification_dedup import gather_needs_clarification  # noqa: E402


class GatherCrossProjectTests(unittest.TestCase):
    def test_repeat_across_two_projects_is_hidden_once(self):
        data = {
            'alpha': [{'id': 'a1', 'task_id': 'T1', 'openQuestions': 'Use v2?'}],
            'beta': [{'id': 'b1', 'task_id': 'T1', 'openQuestions': '  use   V2?  '}],
            'gamma': [{'id': 'g1', 'task_id': 'T9', 'openQuestions': 'Use v2?'}],
        }
        out = gather_needs_clarification(['alpha', 'beta', 'gamma'], lambda p: data[p])
        self.assertEqual(out['projectErrors'], [])
        self.assertEqual(len(out['items']), 2)
        first = out['items'][0]
        self.assertEqual(first['id'], 'a1')
        self.assertEqual(first['hiddenRepeats'], 1)
        self.assertEqual(first['suppressedRowIds'], ['b1'])
        self.assertEqual(out['items'][1]['id'], 'g1')
        self.assertEqual(out['items'][1]['hiddenRepeats'], 0)

    def test_failed_project_is_named_and_others_still_return(self):
        def read_rows(project):
            if project == 'beta':
                raise OSError('disk gone')
            return [{'id': project + '-row', 'task_id': 'T_' + project, 'openQuestions': 'q?'}]

        out = gather_needs_clarification(['alpha', 'beta', 'gamma'], read_rows)
        self.assertEqual(out['projectErrors'], [{'project': 'beta', 'error': 'OSError'}])
        self.assertEqual([r['id'] for r in out['items']], ['alpha-row', 'gamma-row'])

    def test_non_list_read_is_reported_as_project_error(self):
        out = gather_needs_clarification(['alpha'], lambda p: None)
        self.assertEqual(out, {'items': [], 'projectErrors': [{'project': 'alpha', 'error': 'NotARowList'}]})

    def test_error_text_is_not_leaked(self):
        def read_rows(project):
            raise ValueError('secret question text here')

        out = gather_needs_clarification(['alpha'], read_rows)
        self.assertNotIn('secret', repr(out))


if __name__ == '__main__':
    unittest.main()
