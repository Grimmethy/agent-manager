"""A two-piece hub: hub_index.lookup must resolve each piece branch (from the hub's pieceBranches map) to the same hub."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import hub_index  # noqa: E402


def read_json(path):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None


class TwoPieceHub(unittest.TestCase):
    def setUp(self):
        hub_index.reset()
        self.addCleanup(hub_index.reset)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.q = Path(self.tmp.name)
        (self.q / "coordinating").mkdir()
        self.hub = {
            "id": "HUB0935-hub",
            "title": "two piece hub",
            "branch": None,
            "hubLabel": "HUB0935",
            "subTasks": [
                {"id": "HUB0935-01-a", "status": "pending"},
                {"id": "HUB0935-02-b", "status": "pending"},
            ],
            "pieceBranches": {
                "HUB0935-01-a": "agent/piece-a",
                "HUB0935-02-b": "agent/piece-b",
            },
        }
        (self.q / "coordinating" / "hub-0935.json").write_text(json.dumps(self.hub), encoding="utf-8")

    def test_lookup_resolves_both_piece_branches_to_the_hub(self):
        for branch in ("agent/piece-a", "agent/piece-b"):
            hit = hub_index.lookup(self.q, branch, [], read_json)
            self.assertIsNotNone(hit, branch)
            self.assertEqual(hit[0]["id"], "HUB0935-hub")
            self.assertEqual(hit[1], "coordinating")

    def test_lookup_with_piece_names_the_piece_for_each_branch(self):
        hit_a = hub_index.lookup_with_piece(self.q, "agent/piece-a", [], read_json)
        hit_b = hub_index.lookup_with_piece(self.q, "agent/piece-b", [], read_json)
        self.assertEqual(hit_a[0]["id"], "HUB0935-hub")
        self.assertEqual(hit_a[2], "HUB0935-01-a")
        self.assertEqual(hit_b[0]["id"], "HUB0935-hub")
        self.assertEqual(hit_b[2], "HUB0935-02-b")

    def test_an_unknown_branch_still_resolves_to_nothing(self):
        self.assertIsNone(hub_index.lookup(self.q, "agent/other", [], read_json))


if __name__ == "__main__":
    unittest.main()
