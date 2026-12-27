import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import branch_verdict_log as bvl  # noqa: E402
import branch_reverify as br  # noqa: E402


class StoredReasonsTest(unittest.TestCase):
    def test_stored_reason_has_no_commit_count(self):
        with tempfile.TemporaryDirectory() as tmp:
            queue = Path(tmp)
            (queue / 'pending').mkdir()
            task = queue / 'pending' / 'T-1.json'
            task.write_text(json.dumps({'id': 'T-1', 'promptContext': {}}), encoding='utf-8')
            written = bvl.write_task_log(str(queue), ['T-1'], None, 'agent/x', 'needs-work',
                                         ['conflicts with master; 12 commits behind master'], 'deterministic', 'abc')
            self.assertEqual(written, 1)
            detail = json.loads(task.read_text(encoding='utf-8'))['history'][-1]['detail']
            self.assertIn('commits behind', detail)
            self.assertNotIn('12 commits', detail)


class CompareTest(unittest.TestCase):
    def test_counts_compare_equal(self):
        import branch_verdicts as bv
        a = bv.normalize_reasons(['3 commits behind master'])
        b = bv.normalize_reasons(['41 commits behind master'])
        self.assertEqual(a, b)


class DisplayTest(unittest.TestCase):
    def test_display_reason_keeps_count(self):
        b = {'verdict': 'merge', 'behind': 60, 'verifiedAt': None, 'mainBranch': 'master', 'willConflict': False}
        reasons = br.Reasons.of(b, None, {'AGENT_MANAGER_VERDICT_REVERIFY_MAX_BEHIND': '50'})
        self.assertTrue(any('60 commits behind' in r for r in reasons))


if __name__ == '__main__':
    unittest.main()
