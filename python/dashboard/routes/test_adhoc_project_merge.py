"""Unit tests for adhoc_project_merge. In-memory dicts only; no filesystem, queue or app."""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from adhoc_project_merge import ALL, merge_adhoc_projects  # noqa: E402

REGISTRY = [
    {"label": "alpha", "repo": "/repos/alpha"},
    {"label": "beta", "repoRoot": "/repos/beta"},
    {"label": "gamma"},
]


def _rows():
    return {
        "alpha": [{"id": "A1"}, {"id": "A2"}],
        "beta": [{"id": "B1"}],
        "gamma": [{"id": "G1"}],
    }


class MergeAdhocProjectsTests(unittest.TestCase):
    def test_all_returns_every_row(self):
        out = merge_adhoc_projects(REGISTRY, _rows(), ALL)
        ids = sorted((r["project"], r["id"]) for r in out["rows"])
        self.assertEqual(ids, [("alpha", "A1"), ("alpha", "A2"), ("beta", "B1"), ("gamma", "G1")])
        self.assertEqual(out["filteredOut"], {"count": 0, "items": []})

    def test_named_project_keeps_only_its_rows_and_lists_others_in_filtered_out(self):
        out = merge_adhoc_projects(REGISTRY, _rows(), "alpha")
        self.assertEqual([r["id"] for r in out["rows"]], ["A1", "A2"])
        self.assertTrue(all(r["project"] == "alpha" for r in out["rows"]))
        self.assertEqual(out["filteredOut"]["count"], 2)
        self.assertEqual(
            out["filteredOut"]["items"],
            [{"project": "beta", "id": "B1"}, {"project": "gamma", "id": "G1"}],
        )

    def test_unknown_project_raises_with_known_names(self):
        with self.assertRaises(ValueError) as cm:
            merge_adhoc_projects(REGISTRY, _rows(), "nope")
        msg = str(cm.exception)
        self.assertIn("nope", msg)
        for label in ("alpha", "beta", "gamma"):
            self.assertIn(label, msg)
        self.assertIn("alpha, beta, gamma", msg)

    def test_zero_row_project_does_not_stop_merge(self):
        rows = {"alpha": [], "beta": [{"id": "B1"}], "gamma": [{"id": "G1"}]}
        out = merge_adhoc_projects(REGISTRY, rows, ALL)
        self.assertEqual(sorted((r["project"], r["id"]) for r in out["rows"]),
                         [("beta", "B1"), ("gamma", "G1")])

    def test_missing_repo_becomes_unknown(self):
        out = merge_adhoc_projects(REGISTRY, _rows(), ALL)
        repos = {r["project"]: r["repo"] for r in out["rows"]}
        self.assertEqual(repos["alpha"], "/repos/alpha")
        self.assertEqual(repos["beta"], "/repos/beta")
        self.assertEqual(repos["gamma"], "unknown")

    def test_same_id_in_two_projects_is_kept_twice(self):
        rows = {"alpha": [{"id": "X"}], "beta": [{"id": "X"}]}
        out = merge_adhoc_projects(REGISTRY, rows, ALL)
        self.assertEqual(sorted(r["project"] for r in out["rows"]), ["alpha", "beta"])
        self.assertEqual(len(out["rows"]), 2)

    def test_input_rows_are_not_mutated(self):
        rows = _rows()
        merge_adhoc_projects(REGISTRY, rows, ALL)
        self.assertEqual(rows["alpha"][0], {"id": "A1"})


if __name__ == "__main__":
    unittest.main()
