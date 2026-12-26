import copy
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "python", "dashboard"))

from verdict_store import merge_verdict_records  # noqa: E402


def rec(verdict, source, when, reasons=None):
    return {"verdict": verdict, "source": source, "verifiedAt": when, "reasons": reasons or []}


class MergeVerdictRecordsTests(unittest.TestCase):
    def test_person_beats_automatic_even_if_older(self):
        live = {"b": {"s1": rec("hold", "chat", "2026-01-01T00:00:00Z")}}
        pipe = {"b": {"s1": rec("merge", "deterministic", "2026-06-01T00:00:00Z")}}
        merged, conflicts = merge_verdict_records(live, pipe)
        self.assertEqual(merged["b"]["s1"]["source"], "chat")
        self.assertEqual(conflicts, 1)

    def test_person_beats_automatic_when_automatic_is_live(self):
        live = {"b": {"s1": rec("merge", "worker", "2026-06-01T00:00:00Z")}}
        pipe = {"b": {"s1": rec("hold", "manual", "2026-01-01T00:00:00Z")}}
        merged, _ = merge_verdict_records(live, pipe)
        self.assertEqual(merged["b"]["s1"]["source"], "manual")

    def test_later_verifiedat_wins_among_automatic(self):
        live = {"b": {"s1": rec("merge", "deterministic", "2026-01-01T00:00:00Z")}}
        pipe = {"b": {"s1": rec("needs-work", "worker", "2026-03-01T00:00:00Z")}}
        merged, _ = merge_verdict_records(live, pipe)
        self.assertEqual(merged["b"]["s1"]["verdict"], "needs-work")

    def test_later_verifiedat_wins_among_persons(self):
        live = {"b": {"s1": rec("merge", "chat", "2026-05-01T00:00:00Z")}}
        pipe = {"b": {"s1": rec("hold", "manual", "2026-02-01T00:00:00Z")}}
        merged, _ = merge_verdict_records(live, pipe)
        self.assertEqual(merged["b"]["s1"]["verdict"], "merge")

    def test_one_sided_record_is_kept(self):
        live = {"b": {"s1": rec("merge", "chat", "2026-01-01T00:00:00Z")}}
        pipe = {"c": {"s9": rec("hold", "deterministic", "2026-01-01T00:00:00Z")}}
        merged, conflicts = merge_verdict_records(live, pipe)
        self.assertEqual(merged["b"]["s1"]["verdict"], "merge")
        self.assertEqual(merged["c"]["s9"]["verdict"], "hold")
        self.assertEqual(conflicts, 0)

    def test_identical_records_are_not_a_conflict(self):
        r = rec("merge", "chat", "2026-01-01T00:00:00Z")
        merged, conflicts = merge_verdict_records({"b": {"s1": r}}, {"b": {"s1": dict(r)}})
        self.assertEqual(conflicts, 0)
        self.assertEqual(merged["b"]["s1"], r)

    def test_full_tie_keeps_live(self):
        live = {"b": {"s1": rec("merge", "deterministic", "2026-01-01T00:00:00Z")}}
        pipe = {"b": {"s1": rec("needs-work", "worker", "2026-01-01T00:00:00Z")}}
        merged, conflicts = merge_verdict_records(live, pipe)
        self.assertEqual(merged["b"]["s1"]["verdict"], "merge")
        self.assertEqual(conflicts, 1)

    def test_conflict_count_counts_each_differing_sha(self):
        live = {"b": {"s1": rec("merge", "chat", "2026-01-01T00:00:00Z"),
                       "s2": rec("merge", "chat", "2026-01-01T00:00:00Z")}}
        pipe = {"b": {"s1": rec("hold", "deterministic", "2026-02-01T00:00:00Z"),
                       "s2": rec("hold", "deterministic", "2026-02-01T00:00:00Z")}}
        _, conflicts = merge_verdict_records(live, pipe)
        self.assertEqual(conflicts, 2)

    def test_inputs_are_not_mutated(self):
        live = {"b": {"s1": rec("merge", "chat", "2026-01-01T00:00:00Z")}}
        pipe = {"b": {"s1": rec("hold", "deterministic", "2026-06-01T00:00:00Z")},
                "c": {"s2": rec("hold", "worker", "2026-06-01T00:00:00Z")}}
        live0, pipe0 = copy.deepcopy(live), copy.deepcopy(pipe)
        merged, _ = merge_verdict_records(live, pipe)
        self.assertEqual(live, live0)
        self.assertEqual(pipe, pipe0)
        merged["b"]["s1"]["verdict"] = "changed"
        self.assertEqual(live, live0)

    def test_malformed_record_names_branch_and_sha(self):
        bad = {"b": {"abc123": {"verdict": "merge", "source": "chat"}}}
        with self.assertRaises(ValueError) as cm:
            merge_verdict_records(bad, {})
        self.assertIn("b", str(cm.exception))
        self.assertIn("abc123", str(cm.exception))

    def test_unknown_source_raises(self):
        bad = {"b": {"s1": rec("merge", "robot", "2026-01-01T00:00:00Z")}}
        with self.assertRaises(ValueError):
            merge_verdict_records(bad, {})

    def test_non_object_record_raises(self):
        with self.assertRaises(ValueError):
            merge_verdict_records({"b": {"s1": "merge"}}, {})


if __name__ == "__main__":
    unittest.main()
