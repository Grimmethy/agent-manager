'''Regression tests for _compute_queue_page in routes/shared_misc.py.

Run with: python3 -I python/dashboard/tests/test_queue_page.py
'''
import json
import sys
import tempfile
import unittest
from pathlib import Path

_DASHBOARD = Path(__file__).resolve().parents[1]
if str(_DASHBOARD) not in sys.path:
    sys.path.insert(0, str(_DASHBOARD))

from routes.shared_misc import _compute_queue_page  # noqa: E402


class ComputeQueuePageTests(unittest.TestCase):
    def _write_blocked(self, root):
        state_dir = root / 'blocked'
        state_dir.mkdir()
        sources = ['manual', 'pipeline_forensics', 'manual']
        for i, source in enumerate(sources):
            (state_dir / f'T{i}.json').write_text(json.dumps({
                'id': f'T{i}',
                'title': f'Task {i}',
                'source': source,
                'state': 'blocked',
            }), encoding='utf-8')

    def test_unfiltered_returns_items_without_raising(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_blocked(root)
            entries, total = _compute_queue_page(root, 'blocked', None, 0, 10)
            self.assertEqual(total, 3)
            self.assertEqual(len(entries), 3)

    def test_filtered_returns_items_without_raising(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_blocked(root)
            entries, total = _compute_queue_page(root, 'blocked', 'manual', 0, 10)
            self.assertEqual(total, 2)
            self.assertEqual(len(entries), 2)


if __name__ == '__main__':
    unittest.main()
