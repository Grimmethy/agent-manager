"""Tests for hub_piece_branches.py (HUB0935, Feature Forge 'separate-branch hubs' FF-4).

Covers a hub with two pieces on branches A and B, mixed hubs, verdict aggregation, and merge
readiness.

Run: python3 -m unittest python.dashboard.test_hub_piece_branches -v
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import hub_piece_branches as hpb  # noqa: E402


def _branch(name, hub_id=None, conflicts=None, **extra):
    """Build a minimal branch dict. hub_id=None means no hub (not a piece)."""
    b = {"branch": name}
    if hub_id is not None:
        b["hub"] = {"id": hub_id}
    if conflicts is not None:
        b["hubSiblingConflicts"] = conflicts
    b.update(extra)
    return b


# -- group_piece_branches ----------------------------------------------------


class TestGroupPieceBranches(unittest.TestCase):
    def test_group_piece_branches_two_pieces(self):
        """A hub with two pieces on branches A and B."""
        branches = [
            _branch("agent/piece-a", hub_id="hub-1"),
            _branch("agent/piece-b", hub_id="hub-1"),
        ]
        grouped = hpb.group_piece_branches(branches)
        self.assertEqual(grouped, {"hub-1": ["agent/piece-a", "agent/piece-b"]})

    def test_group_piece_branches_mixed_hubs(self):
        """Branches from different hubs end up in separate groups."""
        branches = [
            _branch("agent/piece-a", hub_id="hub-1"),
            _branch("agent/piece-b", hub_id="hub-2"),
            _branch("agent/piece-c", hub_id="hub-1"),
        ]
        grouped = hpb.group_piece_branches(branches)
        self.assertEqual(grouped, {
            "hub-1": ["agent/piece-a", "agent/piece-c"],
            "hub-2": ["agent/piece-b"],
        })

    def test_group_piece_branches_skips_no_hub(self):
        """Branches without a hub field are skipped."""
        branches = [_branch("agent/lonely"), _branch("agent/piece-a", hub_id="hub-1")]
        grouped = hpb.group_piece_branches(branches)
        self.assertEqual(grouped, {"hub-1": ["agent/piece-a"]})

    def test_group_piece_branches_skips_empty_or_none_hub_id(self):
        """A hub with an empty or None id is not a piece of any hub."""
        branches = [
            {"branch": "agent/empty-id", "hub": {"id": ""}},
            {"branch": "agent/none-id", "hub": {"id": None}},
        ]
        self.assertEqual(hpb.group_piece_branches(branches), {})

    def test_group_piece_branches_skips_hub_dict_without_id_key(self):
        """A hub dict with no id key is skipped rather than raising KeyError."""
        branches = [{"branch": "agent/named", "hub": {"name": "x"}}]
        self.assertEqual(hpb.group_piece_branches(branches), {})


# -- aggregate_hub_verdict ---------------------------------------------------


class TestAggregateHubVerdict(unittest.TestCase):
    def test_aggregate_hub_verdict_all_pass(self):
        """Every piece passes -> hub passes."""
        self.assertEqual(hpb.aggregate_hub_verdict(["merge", "merge"]), "pass")

    def test_aggregate_hub_verdict_one_fail(self):
        """One failing piece -> hub fails."""
        self.assertEqual(hpb.aggregate_hub_verdict(["merge", "needs-work"]), "fail")

    def test_aggregate_hub_verdict_missing(self):
        """Any piece with no verdict -> pending."""
        self.assertEqual(hpb.aggregate_hub_verdict([None, "merge"]), "pending")

    def test_aggregate_hub_verdict_pending_overrides_fail(self):
        """Pending beats fail when both are present."""
        self.assertEqual(hpb.aggregate_hub_verdict([None, "needs-work"]), "pending")

    def test_aggregate_hub_verdict_fail_then_missing_is_pending(self):
        """A failing piece ahead of a missing piece -> pending (pending overrides fail)."""
        self.assertEqual(hpb.aggregate_hub_verdict(["fail", None]), "pending")

    def test_aggregate_hub_verdict_missing_then_fail_is_pending(self):
        """A missing piece ahead of a failing piece -> pending."""
        self.assertEqual(hpb.aggregate_hub_verdict([None, "fail"]), "pending")

    def test_aggregate_hub_verdict_all_missing_is_pending(self):
        """Every piece missing a verdict -> pending."""
        self.assertEqual(hpb.aggregate_hub_verdict([None, None]), "pending")

    def test_aggregate_hub_verdict_all_fail(self):
        """Every piece failing (no missing verdicts) -> fail."""
        self.assertEqual(hpb.aggregate_hub_verdict(["fail", "fail"]), "fail")

    def test_aggregate_hub_verdict_empty_list(self):
        """Empty list (no pieces) -> pass."""
        self.assertEqual(hpb.aggregate_hub_verdict([]), "pass")

    def test_aggregate_hub_verdict_empty_string_is_fail(self):
        """An empty-string verdict is not a missing verdict; it counts as a failing piece."""
        self.assertEqual(hpb.aggregate_hub_verdict(["", "merge"]), "fail")


# -- piece_ready_to_merge ----------------------------------------------------


class TestPieceReadyToMerge(unittest.TestCase):
    def test_piece_ready_to_merge_pass_no_conflicts(self):
        """Passing verdict + no conflicts -> ready."""
        branch = _branch("agent/piece-a", hub_id="hub-1")
        self.assertTrue(hpb.piece_ready_to_merge(branch, own_verdict_passes=True))

    def test_piece_ready_to_merge_pass_with_conflicts(self):
        """Passing verdict + sibling conflicts -> NOT ready."""
        branch = _branch("agent/piece-a", hub_id="hub-1", conflicts=["agent/piece-b"])
        self.assertFalse(hpb.piece_ready_to_merge(branch, own_verdict_passes=True))

    def test_piece_ready_to_merge_fail(self):
        """Failing verdict -> NOT ready regardless of conflicts."""
        branch = _branch("agent/piece-a", hub_id="hub-1")
        self.assertFalse(hpb.piece_ready_to_merge(branch, own_verdict_passes=False))

    def test_piece_ready_to_merge_false_when_own_verdict_fails(self):
        """Failing own verdict with no conflicts -> bool False."""
        branch = _branch("agent/x")
        self.assertIs(hpb.piece_ready_to_merge(branch, own_verdict_passes=False), False)

    def test_piece_ready_to_merge_false_with_sibling_conflicts(self):
        """Passing verdict with non-empty sibling conflicts -> bool False."""
        branch = _branch("agent/x", conflicts=["agent/y"])
        self.assertIs(hpb.piece_ready_to_merge(branch, own_verdict_passes=True), False)

    def test_piece_ready_to_merge_true_without_conflicts_key(self):
        """Passing verdict and no conflicts key at all -> bool True."""
        branch = _branch("agent/x")
        self.assertIs(hpb.piece_ready_to_merge(branch, own_verdict_passes=True), True)

    def test_piece_ready_to_merge_returns_bool_for_none_verdict(self):
        """A None verdict -> bool False, not None."""
        branch = _branch("agent/x")
        self.assertIs(hpb.piece_ready_to_merge(branch, own_verdict_passes=None), False)

    def test_piece_ready_to_merge_no_hub_field(self):
        """Branch without hub field has no hubSiblingConflicts key -> treated as empty."""
        branch = {"branch": "agent/lonely"}
        self.assertTrue(hpb.piece_ready_to_merge(branch, own_verdict_passes=True))


if __name__ == "__main__":
    unittest.main()
