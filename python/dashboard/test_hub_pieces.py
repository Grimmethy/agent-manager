"""Tests for hub_pieces.py (HUB1159, Feature Forge 'hubs whose pieces are on separate branches' FF-7).

Run: python3 -m unittest python.dashboard.test_hub_pieces   (from the repo root)
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import hub_pieces as hp  # noqa: E402


def _hub(pieces, branches):
    return {"id": "hub-1", "subTasks": pieces, "pieceBranches": branches}


class PieceForBranchTests(unittest.TestCase):
    def test_returns_the_piece_mapped_to_the_branch(self):
        hub = _hub([{"id": "P1"}, {"id": "P2"}], {"P1": "agent/a", "P2": "agent/b"})
        self.assertEqual(hp._piece_for_branch(hub, "agent/b"), {"id": "P2"})

    def test_none_for_a_branch_no_piece_maps_to(self):
        hub = _hub([{"id": "P1"}], {"P1": "agent/a"})
        self.assertIsNone(hp._piece_for_branch(hub, "agent/other"))

    def test_none_when_piece_branches_is_not_a_dict(self):
        self.assertIsNone(hp._piece_for_branch({"pieceBranches": ["agent/a"]}, "agent/a"))


class HubAllPiecesMergedTests(unittest.TestCase):
    def lookup(self, hub):
        return lambda branch: hp._piece_for_branch(hub, branch)

    def test_true_when_every_branch_maps_to_a_merged_piece(self):
        hub = _hub([{"id": "P1", "mergedAt": "2026-12-03T00:00:00Z"}, {"id": "P2", "mergedAt": "2026-12-03T01:00:00Z"}],
                   {"P1": "agent/a", "P2": "agent/b"})
        self.assertTrue(hp.hub_all_pieces_merged(hub, self.lookup(hub)))

    def test_false_when_one_piece_is_not_merged(self):
        hub = _hub([{"id": "P1", "mergedAt": "2026-12-03T00:00:00Z"}, {"id": "P2"}], {"P1": "agent/a", "P2": "agent/b"})
        self.assertFalse(hp.hub_all_pieces_merged(hub, self.lookup(hub)))

    def test_false_for_an_empty_or_missing_piece_branches(self):
        self.assertFalse(hp.hub_all_pieces_merged(_hub([], {}), lambda b: None))
        self.assertFalse(hp.hub_all_pieces_merged({"subTasks": []}, lambda b: None))

    def test_false_when_a_branch_has_no_piece(self):
        hub = _hub([{"id": "P1", "mergedAt": "x"}], {"P1": "agent/a", "P9": "agent/z"})
        self.assertFalse(hp.hub_all_pieces_merged(hub, self.lookup(hub)))


if __name__ == "__main__":
    unittest.main()
