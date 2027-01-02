"""Unit tests for requeue_continuation.plan_blocked_requeue. In-memory only; no filesystem."""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from requeue_continuation import CONTINUATION_FIELDS, plan_blocked_requeue  # noqa: E402

CONTINUATION = {
    "isAgenticContinuation": True,
    "priorPartialDiff": "--- a/x.py\n+++ b/x.py\n",
    "agenticContinuationNote": "the pass ran out of turns",
    "agenticContinuationCount": 1,
}


class PlanBlockedRequeueTests(unittest.TestCase):
    def test_field_names_present(self):
        for name in CONTINUATION_FIELDS:
            self.assertIsInstance(name, str)
        self.assertEqual(
            set(CONTINUATION_FIELDS),
            {"priorPartialDiff", "agenticContinuationNote", "agenticContinuationCount",
             "isAgenticContinuation", "priorRejectionFeedback"},
        )

    def test_carried_diff_with_feedback(self):
        plan = plan_blocked_requeue(dict(CONTINUATION), "use the other file", False)
        self.assertTrue(plan["partialKept"])
        self.assertEqual(plan["fields"]["priorPartialDiff"], CONTINUATION["priorPartialDiff"])
        self.assertIs(plan["fields"]["isAgenticContinuation"], True)
        self.assertEqual(plan["fields"]["agenticContinuationCount"], 1)
        self.assertIn("Operator feedback: use the other file", plan["fields"]["agenticContinuationNote"])
        self.assertEqual(plan["fields"]["priorRejectionFeedback"], ["use the other file"])
        self.assertEqual(plan["history"], [])
        self.assertTrue(plan["resumes"].strip())

    def test_carried_diff_empty_feedback(self):
        plan = plan_blocked_requeue(dict(CONTINUATION), "", False)
        self.assertTrue(plan["partialKept"])
        self.assertEqual(plan["fields"]["agenticContinuationNote"], CONTINUATION["agenticContinuationNote"])
        self.assertEqual(plan["fields"]["priorRejectionFeedback"], [])
        self.assertTrue(plan["resumes"].strip())

    def test_fresh_true_discards_diff_into_history(self):
        plan = plan_blocked_requeue(dict(CONTINUATION), "start over", True)
        self.assertFalse(plan["partialKept"])
        self.assertEqual(plan["fields"], {})
        self.assertEqual(len(plan["history"]), 1)
        entry = plan["history"][0]
        self.assertEqual(entry["priorPartialDiff"], CONTINUATION["priorPartialDiff"])
        self.assertEqual(entry["agenticContinuationNote"], CONTINUATION["agenticContinuationNote"])
        self.assertTrue(plan["resumes"].strip())

    def test_non_boolean_fresh_treated_as_false(self):
        for value in ("yes", 1, None, "True"):
            plan = plan_blocked_requeue(dict(CONTINUATION), "", value)
            self.assertTrue(plan["partialKept"], msg=repr(value))
            self.assertEqual(plan["fields"]["priorPartialDiff"], CONTINUATION["priorPartialDiff"])
            self.assertTrue(plan["resumes"].strip())

    def test_normal_blocked_task_gets_no_continuation_fields(self):
        plan = plan_blocked_requeue({"blockedReason": "review rejected"}, "", False)
        self.assertEqual(plan["fields"], {})
        self.assertEqual(plan["history"], [])
        self.assertFalse(plan["partialKept"])
        self.assertTrue(plan["resumes"].strip())

    def test_continuation_without_diff_not_carried(self):
        source = {"isAgenticContinuation": True, "priorPartialDiff": ""}
        plan = plan_blocked_requeue(source, "", False)
        self.assertEqual(plan["fields"], {})
        self.assertFalse(plan["partialKept"])
        self.assertTrue(plan["resumes"].strip())

    def test_done_origin_record_keeps_captured_fields(self):
        source = {
            "priorPartialDiff": "diff --git a/y.py b/y.py\n",
            "headCommit": "abc123def456",
            "keepRef": "refs/keep/T1",
        }
        plan = plan_blocked_requeue(source, "", False)
        self.assertTrue(plan["partialKept"])
        self.assertEqual(plan["fields"]["priorPartialDiff"], source["priorPartialDiff"])
        self.assertEqual(plan["fields"]["headCommit"], "abc123def456")
        self.assertEqual(plan["fields"]["keepRef"], "refs/keep/T1")
        self.assertIs(plan["fields"]["isAgenticContinuation"], False)
        self.assertTrue(plan["resumes"].strip())

    def test_done_origin_record_fresh_keeps_nothing(self):
        source = {
            "priorPartialDiff": "diff --git a/y.py b/y.py\n",
            "headCommit": "abc123def456",
            "keepRef": "refs/keep/T1",
        }
        plan = plan_blocked_requeue(source, "", True)
        self.assertFalse(plan["partialKept"])
        self.assertEqual(plan["fields"], {})

    def test_diff_without_keep_ref_or_continuation_not_carried(self):
        plan = plan_blocked_requeue({"priorPartialDiff": "diff --git a/z.py b/z.py\n"}, "", False)
        self.assertEqual(plan["fields"], {})
        self.assertFalse(plan["partialKept"])

    def test_non_dict_source_and_non_str_feedback(self):
        plan = plan_blocked_requeue(None, None, False)
        self.assertEqual(plan["fields"], {})
        self.assertFalse(plan["partialKept"])
        self.assertTrue(plan["resumes"].strip())

    def test_requeue_origin_fresh_keeps_nothing(self):
        source = {
            "priorPartialDiff": "diff --git a/w.py b/w.py\n",
            "headCommit": "abc123def456",
            "keepRef": "refs/keep/T2",
        }
        plan = plan_blocked_requeue(source, "start over", True)
        self.assertFalse(plan["partialKept"])
        self.assertEqual(plan["fields"], {})
        self.assertEqual(plan["history"], [])
        self.assertEqual(plan["resumes"], "Starts from a clean worktree.")

    def test_whitespace_keep_ref_is_not_requeue_origin(self):
        source = {"priorPartialDiff": "diff --git a/y.py b/y.py\n", "keepRef": "   "}
        plan = plan_blocked_requeue(source, "", False)
        self.assertEqual(plan["fields"], {})
        self.assertFalse(plan["partialKept"])
        self.assertTrue(plan["resumes"].strip())

    def test_requeue_origin_head_commit_must_be_nonempty_string(self):
        for head in ("  ", 123, None):
            source = {
                "priorPartialDiff": "diff --git a/y.py b/y.py\n",
                "headCommit": head,
                "keepRef": "refs/keep/T3",
            }
            plan = plan_blocked_requeue(source, "", False)
            self.assertTrue(plan["partialKept"], msg=repr(head))
            self.assertEqual(plan["fields"]["keepRef"], "refs/keep/T3", msg=repr(head))
            self.assertNotIn("headCommit", plan["fields"], msg=repr(head))

    def test_requeue_origin_empty_note_feedback_has_no_leading_newline(self):
        source = {"priorPartialDiff": "diff --git a/y.py b/y.py\n", "keepRef": "refs/keep/T4"}
        plan = plan_blocked_requeue(source, "use X", False)
        self.assertEqual(plan["fields"]["agenticContinuationNote"], "Operator feedback: use X")

    def test_requeue_origin_count_missing_or_bool_is_zero(self):
        base = {"priorPartialDiff": "diff --git a/y.py b/y.py\n", "keepRef": "refs/keep/T5"}
        plan = plan_blocked_requeue(dict(base), "", False)
        self.assertEqual(plan["fields"]["agenticContinuationCount"], 0)
        plan = plan_blocked_requeue(dict(base, agenticContinuationCount=True), "", False)
        self.assertEqual(plan["fields"]["agenticContinuationCount"], 0)


if __name__ == "__main__":
    unittest.main()
