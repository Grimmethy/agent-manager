'''Tests for waitingCount and stuck-row ordering in queue_project_filter.

Run with: python3 -I python/dashboard/tests/test_queue_waiting_count.py
'''
import importlib.util
import unittest
from pathlib import Path

_MOD_PATH = Path(__file__).resolve().parents[1] / 'routes' / 'queue_project_filter.py'
_spec = importlib.util.spec_from_file_location('queue_project_filter', _MOD_PATH)
qpf = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(qpf)


class WaitingCountTests(unittest.TestCase):
    def test_chain_counts_transitive_dependents(self):
        full = [
            {'id': 'A', 'dependsOn': []},
            {'id': 'B', 'dependsOn': ['A']},
            {'id': 'C', 'dependsOn': ['B']},
        ]
        counts = qpf._waiting_counts(full)
        self.assertEqual(counts['A'], 2)
        self.assertEqual(counts['B'], 1)
        self.assertEqual(counts['C'], 0)

    def test_cycle_terminates(self):
        full = [
            {'id': 'X', 'dependsOn': ['Y']},
            {'id': 'Y', 'dependsOn': ['X']},
        ]
        counts = qpf._waiting_counts(full)
        self.assertEqual(counts['X'], 1)
        self.assertEqual(counts['Y'], 1)

    def test_stuck_rows_sorted_with_id_tiebreak(self):
        full = [
            {'id': 'A', 'dependsOn': []},
            {'id': 'P', 'dependsOn': ['A']},
            {'id': 'B', 'dependsOn': []},
            {'id': 'R', 'dependsOn': ['B']},
            {'id': 'S', 'dependsOn': ['B']},
            {'id': 'N', 'dependsOn': []},
        ]
        rows = [
            {'id': 'A', 'state': 'blocked'},
            {'id': 'P', 'state': 'pending'},
            {'id': 'B', 'state': 'blocked'},
            {'id': 'R', 'state': 'pending'},
            {'id': 'S', 'state': 'pending'},
            {'id': 'N', 'state': 'needs-clarification'},
        ]
        out = qpf._sort_stuck_rows(rows, qpf._waiting_counts(full))
        self.assertEqual([r['id'] for r in out], ['B', 'P', 'A', 'R', 'S', 'N'])
        by = {r['id']: r for r in out}
        self.assertEqual(by['B']['waitingCount'], 2)
        self.assertEqual(by['A']['waitingCount'], 1)
        self.assertEqual(by['N']['waitingCount'], 0)
        for tid in ('P', 'R', 'S'):
            self.assertNotIn('waitingCount', by[tid])

    def test_empty_rows(self):
        self.assertEqual(qpf._sort_stuck_rows([], {}), [])


if __name__ == '__main__':
    unittest.main()
