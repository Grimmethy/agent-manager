"""Hub-level verdict: a hub passes only when every piece branch passes; a missing verdict is 'pending'."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import branch_verdicts  # noqa: E402


class HubVerdictTests(unittest.TestCase):
    def test_pending_while_only_one_piece_has_passed(self):
        verdicts = {"A": "merge", "B": None}
        result = branch_verdicts.hub_verdict(["A", "B"], lambda b: verdicts[b])
        self.assertEqual(result, "pending")

    def test_pass_once_every_piece_has_passed(self):
        verdicts = {"A": "merge", "B": "merge"}
        result = branch_verdicts.hub_verdict(["A", "B"], lambda b: verdicts[b])
        self.assertEqual(result, "pass")


if __name__ == "__main__":
    unittest.main()
