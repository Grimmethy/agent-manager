"""Tests for the apply-gate authority decision (python/dashboard/apply_gate_authority.py)
and the provenance/reviewVotes split in _summarize_task_record.

Run: python3 -m unittest python/dashboard/tests/test_apply_gate_authority.py
"""
import sys
import unittest
from pathlib import Path

DASHBOARD = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(DASHBOARD))

from apply_gate_authority import (  # noqa: E402
    HOLD_REASON_NO_STRUCTURED_VOTE,
    apply_decision,
    apply_gate_held_event,
)


class TestApplyDecision(unittest.TestCase):
    def test_structured_approved_true_is_allowed(self):
        record = {"id": "t-1", "majorityVote": {"approved": True, "yes": 2, "no": 0, "voters": ["a", "b"]}}
        allow, reason = apply_decision(record)
        self.assertTrue(allow)
        self.assertIsInstance(reason, str)
        self.assertTrue(reason)

    def test_legacy_history_approved_only_is_held(self):
        record = {
            "id": "t-2",
            "history": [{"stage": "approved", "at": "2026-01-01T00:00:00Z", "detail": "looks good"}],
        }
        allow, reason = apply_decision(record)
        self.assertFalse(allow)
        self.assertEqual(reason, HOLD_REASON_NO_STRUCTURED_VOTE)

    def test_legacy_record_gets_apply_gate_held_event(self):
        event = apply_gate_held_event("t-2", HOLD_REASON_NO_STRUCTURED_VOTE)
        self.assertEqual(event, {
            "stage": "apply-gate-held",
            "reason": "no-structured-majority-vote",
            "taskId": "t-2",
        })

    def test_stale_approved_detail_with_majority_vote_false_is_held(self):
        record = {
            "id": "t-3",
            "history": [{"stage": "approved", "at": "2026-01-01T00:00:00Z", "detail": "approved earlier"}],
            "majorityVote": {"approved": False, "yes": 0, "no": 3, "voters": ["a", "b", "c"]},
        }
        allow, reason = apply_decision(record)
        self.assertFalse(allow)
        self.assertTrue(reason)

    def test_non_bool_approved_is_held_as_no_structured_vote(self):
        record = {"id": "t-4", "majorityVote": {"approved": "yes", "yes": 1, "no": 0, "voters": []}}
        allow, reason = apply_decision(record)
        self.assertFalse(allow)
        self.assertEqual(reason, HOLD_REASON_NO_STRUCTURED_VOTE)


class TestSummarizeProvenance(unittest.TestCase):
    def test_provenance_note_from_history_and_review_votes_only_from_majority_vote(self):
        import app_branch_helpers as h

        data = {
            "id": "t-5",
            "history": [
                {"stage": "approved", "at": "2026-01-01T00:00:00Z", "detail": "approved by old note"},
            ],
        }
        out = h._summarize_task_record(data, "done")
        self.assertEqual(out["provenanceNote"], "approved by old note")
        self.assertIsNone(out["reviewVotes"])

    def test_review_votes_come_from_structured_majority_vote(self):
        import app_branch_helpers as h

        data = {
            "id": "t-6",
            "history": [],
            "majorityVote": {"approved": True, "yes": 2, "no": 1, "voters": ["a", "b", "c"]},
        }
        out = h._summarize_task_record(data, "done")
        self.assertEqual(out["reviewVotes"], {"approved": True, "yes": 2, "no": 1, "voters": ["a", "b", "c"]})


if __name__ == "__main__":
    unittest.main()
