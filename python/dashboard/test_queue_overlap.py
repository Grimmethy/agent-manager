"""Tests for python.dashboard.queue_overlap.find_overlaps.

Run: python -m unittest python.dashboard.test_queue_overlap -v
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from queue_overlap import find_overlaps


class TestFindOverlaps(unittest.TestCase):
    """Test the pure find_overlaps function."""

    def test_empty_task_pairs(self):
        """Empty task_pairs returns empty list regardless of open_pieces."""
        open_pieces = [
            {"hub_id": "hub1", "file": "src/a.py", "route": "/r1", "status": "open"},
        ]
        result = find_overlaps([], open_pieces)
        self.assertEqual(result, [])

    def test_empty_open_pieces(self):
        """Empty open_pieces returns empty list regardless of task_pairs."""
        task_pairs = [("src/a.py", "/r1")]
        result = find_overlaps(task_pairs, [])
        self.assertEqual(result, [])

    def test_both_empty(self):
        """Both empty inputs return empty list."""
        result = find_overlaps([], [])
        self.assertEqual(result, [])

    def test_whitespace_normalization(self):
        """Leading/trailing whitespace in file/route is stripped."""
        task_pairs = [("src/a.py", "/r1")]
        open_pieces = [
            {"hub_id": "hub1", "file": "  src/a.py  ", "route": "  /r1  ", "status": "open"},
        ]
        result = find_overlaps(task_pairs, open_pieces)
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0][0], "hub1")

    def test_backslash_normalization(self):
        """Backslashes in file/route are converted to forward slashes."""
        task_pairs = [("src/a.py", "/r1")]
        open_pieces = [
            {"hub_id": "hub1", "file": "src\\a.py", "route": "\\r1", "status": "open"},
        ]
        result = find_overlaps(task_pairs, open_pieces)
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0][0], "hub1")

    def test_file_and_route_match(self):
        """Both file and route must match for a match."""
        task_pairs = [("src/a.py", "/r1")]
        open_pieces = [
            {"hub_id": "hub1", "file": "src/a.py", "route": "/r1", "status": "open"},
        ]
        result = find_overlaps(task_pairs, open_pieces)
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0][0], "hub1")

    def test_file_only_no_match(self):
        """Same file but different route produces no match."""
        task_pairs = [("src/a.py", "/r1")]
        open_pieces = [
            {"hub_id": "hub1", "file": "src/a.py", "route": "/r2", "status": "open"},
        ]
        result = find_overlaps(task_pairs, open_pieces)
        self.assertEqual(result, [])

    def test_route_only_no_match(self):
        """Same route but different file produces no match."""
        task_pairs = [("src/a.py", "/r1")]
        open_pieces = [
            {"hub_id": "hub1", "file": "src/b.py", "route": "/r1", "status": "open"},
        ]
        result = find_overlaps(task_pairs, open_pieces)
        self.assertEqual(result, [])

    def test_done_exclusion(self):
        """Pieces with status 'done' are excluded."""
        task_pairs = [("src/a.py", "/r1")]
        open_pieces = [
            {"hub_id": "hub1", "file": "src/a.py", "route": "/r1", "status": "done"},
        ]
        result = find_overlaps(task_pairs, open_pieces)
        self.assertEqual(result, [])

    def test_retired_exclusion(self):
        """Pieces with status 'retired' are excluded."""
        task_pairs = [("src/a.py", "/r1")]
        open_pieces = [
            {"hub_id": "hub1", "file": "src/a.py", "route": "/r1", "status": "retired"},
        ]
        result = find_overlaps(task_pairs, open_pieces)
        self.assertEqual(result, [])

    def test_deduplication(self):
        """A piece hit by multiple task pairs appears only once."""
        task_pairs = [("src/a.py", "/r1"), ("src/a.py", "/r1"), ("src/a.py", "/r1")]
        open_pieces = [
            {"hub_id": "hub1", "file": "src/a.py", "route": "/r1", "status": "open"},
        ]
        result = find_overlaps(task_pairs, open_pieces)
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0][0], "hub1")

    def test_deduplication_multiple_pieces(self):
        """Multiple pieces, each appearing only once even if they match multiple pairs."""
        task_pairs = [("src/a.py", "/r1"), ("src/b.py", "/r2")]
        open_pieces = [
            {"hub_id": "hub1", "file": "src/a.py", "route": "/r1", "status": "open"},
            {"hub_id": "hub2", "file": "src/b.py", "route": "/r2", "status": "open"},
        ]
        result = find_overlaps(task_pairs, open_pieces)
        self.assertEqual(len(result), 2)
        hub_ids = [r[0] for r in result]
        self.assertIn("hub1", hub_ids)
        self.assertIn("hub2", hub_ids)

    def test_input_order_preserved(self):
        """Result list preserves input order of open_pieces."""
        task_pairs = [("src/a.py", "/r1"), ("src/b.py", "/r2")]
        open_pieces = [
            {"hub_id": "hub2", "file": "src/b.py", "route": "/r2", "status": "open"},
            {"hub_id": "hub1", "file": "src/a.py", "route": "/r1", "status": "open"},
        ]
        result = find_overlaps(task_pairs, open_pieces)
        self.assertEqual(len(result), 2)
        self.assertEqual(result[0][0], "hub2")
        self.assertEqual(result[1][0], "hub1")

    def test_same_file_other_route_reports_while_other_hub_covers_first_route(self):
        """A new piece on (file, /r2) still reports the open hub on (file, /r2) even though
        an open hub covers (file, /r1): the match is per (file, route), never per file."""
        task_pairs = [("src/a.py", "/r2")]
        open_pieces = [
            {"hub_id": "hub1", "file": "src/a.py", "route": "/r1", "status": "open"},
            {"hub_id": "hub2", "file": "src/a.py", "route": "/r2", "status": "open"},
        ]
        result = find_overlaps(task_pairs, open_pieces)
        self.assertEqual([r[0] for r in result], ["hub2"])

    def test_abandoned_covering_hub_does_not_suppress_same_file_route_warning(self):
        """A non-open (abandoned) hub on the same (file, route) is still returned, so the
        overlap warning fires and is not hidden by that hub."""
        task_pairs = [("src/a.py", "/r1")]
        open_pieces = [
            {"hub_id": "hub1", "file": "src/a.py", "route": "/r1", "status": "abandoned"},
        ]
        result = find_overlaps(task_pairs, open_pieces)
        self.assertEqual([r[0] for r in result], ["hub1"])


if __name__ == "__main__":
    unittest.main()
