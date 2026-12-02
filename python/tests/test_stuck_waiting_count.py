"""Tests for waitingCount on stuck rows in queue_project_filter. Run with python -I."""
import importlib.util
import sys
from pathlib import Path

_MOD_PATH = Path(__file__).resolve().parents[1] / 'dashboard' / 'routes' / 'queue_project_filter.py'
_spec = importlib.util.spec_from_file_location('queue_project_filter', _MOD_PATH)
qpf = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(qpf)


def test_fallback_counts_transitive_dependents():
    full = [
        {'id': 'A', 'state': 'blocked', 'dependsOn': []},
        {'id': 'B', 'state': 'pending', 'dependsOn': ['A']},
        {'id': 'C', 'state': 'pending', 'dependsOn': ['B']},
        {'id': 'D', 'state': 'pending', 'dependsOn': ['C']},
    ]
    rev = qpf._reverse_map(full)
    assert qpf._waiting_count_for('A', full[0], rev) == 3


def test_field_path_uses_dependentsTotal():
    piece = {'id': 'A', 'dependentsTotal': 7, 'dependsOn': []}
    assert qpf._waiting_count_for('A', piece, {}) == 7


def test_cyclic_dependsOn_terminates():
    full = [
        {'id': 'X', 'state': 'blocked', 'dependsOn': ['Y']},
        {'id': 'Y', 'state': 'blocked', 'dependsOn': ['X']},
    ]
    rev = qpf._reverse_map(full)
    assert qpf._waiting_count_for('X', full[0], rev) == 1


def test_stuck_rows_sorted_and_only_stuck_rows_get_field():
    full = [
        {'id': 'A', 'state': 'blocked', 'dependsOn': []},
        {'id': 'P', 'state': 'pending', 'dependsOn': ['A']},
        {'id': 'B', 'state': 'blocked', 'dependsOn': []},
        {'id': 'R', 'state': 'pending', 'dependsOn': ['B']},
        {'id': 'S', 'state': 'pending', 'dependsOn': ['B']},
        {'id': 'N', 'state': 'needs-clarification', 'dependsOn': []},
    ]
    rows = [{'id': x['id'], 'state': x['state']} for x in full]
    out = qpf._enrich_rows(rows, full)
    assert [r['id'] for r in out] == ['B', 'P', 'A', 'R', 'S', 'N'], [r['id'] for r in out]
    by = {r['id']: r for r in out}
    assert by['B']['waitingCount'] == 2
    assert by['A']['waitingCount'] == 1
    assert by['N']['waitingCount'] == 0
    for tid in ('P', 'R', 'S'):
        assert 'waitingCount' not in by[tid]


if __name__ == '__main__':
    failed = 0
    for name, fn in sorted((k, v) for k, v in globals().items() if k.startswith('test_') and callable(v)):
        try:
            fn()
            print('PASS', name)
        except AssertionError as exc:
            failed += 1
            print('FAIL', name, exc)
    sys.exit(1 if failed else 0)
