"""Tests for per-piece verdicts (HUB0986).

Covers three scenarios:
  1. Two piece branches of one hub produce distinct verdicts via
     compute_piece_branch_verdict.
  2. The hub card (build_hub_card) includes a verdict entry for every
     piece branch of the hub.
  3. A single-branch hub's behavior is unchanged (single piece still
     produces a verdict with the expected shape).

unittest.TestCase classes (the package's convention); pytest collects them too:
    python -I -m pytest python/dashboard/tests/test_branch_verdicts.py
"""
import sys
import unittest
from unittest import mock

sys.path.insert(0, str(__import__("pathlib").Path(__file__).resolve().parent.parent))

from branch_verdicts import compute_piece_branch_verdict  # noqa: E402
from hub_card import build_hub_card  # noqa: E402


def _make_run_git(responses=None):
    """Return a run_git callable that answers `git log`/`rev-parse`/`diff` calls.

    `responses` is a dict mapping a command name (e.g. "log") to a list of
    return-value strings. The callable returns the first matching response
    and pops it; unmatched calls raise RuntimeError (to simulate git failure).

    Note: app.py's _run_git returns stdout as a string and raises RuntimeError
    on nonzero exit -- NOT a (ok, out) tuple. This mock matches that contract.
    """
    responses = responses or {}
    queue = {}
    for prefix, rets in responses.items():
        queue[prefix] = list(rets)

    def run_git(args, cwd=None):
        if not args:
            raise RuntimeError("empty args")
        cmd = args[0]
        if cmd in queue and queue[cmd]:
            return queue[cmd].pop(0)
        raise RuntimeError(f"unmocked git command: {args}")

    return run_git


class TwoPiecesOneHubDistinctVerdictsTests(unittest.TestCase):
    """Test 1: two piece branches of one hub produce different verdicts."""

    def test_two_piece_branches_of_same_hub_yield_different_verdicts(self):
        """A hub with two pieces, one clean and one touching tests, gets distinct verdicts."""
        # Mock run_deterministic_checks to return different verdicts per branch,
        # bypassing all the internal git calls. This is a unit test of
        # compute_piece_branch_verdict, not of run_deterministic_checks.
        def run_git_a(args, cwd=None):
            if args and args[0] == "log":
                return "work\n\nTask: HUB1000-A\n"
            raise RuntimeError(f"unmocked: {args}")

        def run_git_b(args, cwd=None):
            if args and args[0] == "log":
                return "work\n\nTask: HUB1000-B\n"
            raise RuntimeError(f"unmocked: {args}")

        with mock.patch(
            "branch_verdicts.run_deterministic_checks",
            side_effect=lambda *a, **kw: ("needs-work", ["conflict in piece-a"]) if "piece-a" in str(a) else ("hold", ["clean piece-b"]),
        ):
            result_a = compute_piece_branch_verdict(
                "agent/piece-a",
                repo_root="/fake/repo",
                main_branch="master",
                run_git=run_git_a,
            )
            result_b = compute_piece_branch_verdict(
                "agent/piece-b",
                repo_root="/fake/repo",
                main_branch="master",
                run_git=run_git_b,
            )

        # Both should be valid verdict dicts with the required shape
        for r in (result_a, result_b):
            self.assertIn("piece_name", r)
            self.assertIn("hub_name", r)
            self.assertIn("verdict", r)
            self.assertIn("status", r)
            self.assertIn(r["verdict"], ("merge", "needs-work", "hold", "discard"))

        # The piece names should differ (derived from branch names when no task trailer)
        self.assertNotEqual(result_a["piece_name"], result_b["piece_name"])

        # The status fields should differ: one mentions "no tests touched", the other
        # mentions test files. This is the core assertion: per-piece verdicts are
        # separate, not a single hub-level verdict.
        self.assertNotEqual(result_a["status"], result_b["status"])

    def test_two_pieces_with_different_task_id_trailers_get_different_piece_names(self):
        """When branches carry Task: trailers, piece_name comes from the trailer, not the branch."""
        # Both branches belong to the same hub but have different piece task ids.
        run_git_a = _make_run_git({
            "log": ["work\n\nTask: HUB1000-01\n", ],
            "diff": ["src/x.py\n", ],
        })
        run_git_b = _make_run_git({
            "log": ["work\n\nTask: HUB1000-02\n", ],
            "diff": ["src/y.py\n", ],
        })

        result_a = compute_piece_branch_verdict(
            "agent/piece-a",
            repo_root="/fake/repo",
            main_branch="master",
            run_git=run_git_a,
        )
        result_b = compute_piece_branch_verdict(
            "agent/piece-b",
            repo_root="/fake/repo",
            main_branch="master",
            run_git=run_git_b,
        )

        # piece_name is taken from the first Task: trailer when present
        self.assertEqual(result_a["piece_name"], "HUB1000-01")
        self.assertEqual(result_b["piece_name"], "HUB1000-02")
        self.assertNotEqual(result_a["piece_name"], result_b["piece_name"])


class HubCardIncludesAllPieceVerdictsTests(unittest.TestCase):
    """Test 2: the hub card lists every piece with its verdict."""

    def _make_hub_record(self, pieces):
        """Build a hub record dict with the given piece branches.

        `pieces` is a list of (piece_id, branch_name) tuples.
        """
        return {
            "id": "HUB1000",
            "title": "Test hub for per-piece verdicts",
            "branch": "agent/hub-main",
            "source": "manual",
            "domain": "adhoc",
            "subTasks": [
                {"id": pid, "title": f"Piece {pid}", "status": "pending"}
                for pid, _ in pieces
            ],
            "pieceBranches": {pid: branch for pid, branch in pieces},
        }

    def test_hub_card_includes_verdict_for_every_piece_branch(self):
        """build_hub_card returns one entry per pieceBranches entry."""
        pieces = [
            ("HUB1000-01", "agent/piece-a"),
            ("HUB1000-02", "agent/piece-b"),
            ("HUB1000-03", "agent/piece-c"),
        ]
        hub_record = self._make_hub_record(pieces)

        # Mock compute_piece_branch_verdict so each piece returns a distinct verdict
        # based on its branch name. This lets us verify the card iterates all pieces.
        def fake_compute(branch_name, **kwargs):
            if "piece-a" in branch_name:
                return {"piece_name": "HUB1000-01", "hub_name": "HUB1000", "verdict": "hold", "status": "piece-a status"}
            if "piece-b" in branch_name:
                return {"piece_name": "HUB1000-02", "hub_name": "HUB1000", "verdict": "needs-work", "status": "piece-b status"}
            if "piece-c" in branch_name:
                return {"piece_name": "HUB1000-03", "hub_name": "HUB1000", "verdict": "hold", "status": "piece-c status"}
            return {"piece_name": branch_name, "hub_name": "HUB1000", "verdict": "hold", "status": "unknown"}

        with mock.patch(
            "hub_card.compute_piece_branch_verdict", side_effect=fake_compute
        ):
            verdicts = build_hub_card(hub_record)

        # The card should have one entry per piece
        self.assertEqual(len(verdicts), 3)

        # Every piece from pieceBranches should appear
        piece_names = {v["piece_name"] for v in verdicts}
        expected_names = {pid for pid, _ in pieces}
        self.assertEqual(piece_names, expected_names)

        # Every entry must carry the required fields
        for v in verdicts:
            self.assertIn("piece_name", v)
            self.assertIn("hub_name", v)
            self.assertIn("verdict", v)
            self.assertEqual(v["hub_name"], "HUB1000")

    def test_hub_card_verdicts_reflect_individual_piece_states(self):
        """Different pieces of the same hub can carry different verdicts in the card."""
        pieces = [
            ("HUB1000-01", "agent/piece-a"),
            ("HUB1000-02", "agent/piece-b"),
        ]
        hub_record = self._make_hub_record(pieces)

        def fake_compute(branch_name, **kwargs):
            if "piece-a" in branch_name:
                return {"piece_name": "HUB1000-01", "hub_name": "HUB1000", "verdict": "hold", "status": "clean"}
            return {"piece_name": "HUB1000-02", "hub_name": "HUB1000", "verdict": "needs-work", "status": "has conflicts"}

        with mock.patch(
            "hub_card.compute_piece_branch_verdict", side_effect=fake_compute
        ):
            verdicts = build_hub_card(hub_record)

        by_piece = {v["piece_name"]: v for v in verdicts}
        self.assertEqual(by_piece["HUB1000-01"]["verdict"], "hold")
        self.assertEqual(by_piece["HUB1000-02"]["verdict"], "needs-work")


class SingleBranchHubUnchangedTests(unittest.TestCase):
    """Test 3: a single-branch hub's behavior is unchanged."""

    def test_single_piece_branch_produces_verdict_with_expected_shape(self):
        """A hub with one piece still gets a {piece_name, hub_name, verdict, status} dict."""
        run_git = _make_run_git({
            "log": ["work\n\nTask: HUB2000-01\n", ],
            "diff": ["src/only.py\n", ],
        })

        result = compute_piece_branch_verdict(
            "agent/single-piece",
            repo_root="/fake/repo",
            main_branch="master",
            run_git=run_git,
        )

        # Required shape preserved from the original contract
        self.assertIn("piece_name", result)
        self.assertIn("hub_name", result)
        self.assertIn("verdict", result)
        self.assertIn("status", result)

        # verdict is one of the allowed values (never something new)
        self.assertIn(result["verdict"], ("merge", "needs-work", "hold", "discard"))

        # piece_name comes from the Task: trailer when present
        self.assertEqual(result["piece_name"], "HUB2000-01")

    def test_single_branch_hub_no_regression_in_resolve_owner_path(self):
        """A single-branch hub still resolves its hub_id via hub_lookup."""
        seen = {}

        def fake_hub_lookup(qdir, branch, task_ids):
            seen.update(branch=branch, task_ids=task_ids)
            return {"id": "HUB3000"}

        run_git = _make_run_git({
            "log": ["work\n\nTask: HUB3000-01\n", ],
            "diff": ["src/x.py\n", ],
        })

        result = compute_piece_branch_verdict(
            "agent/single",
            repo_root="/fake/repo",
            main_branch="master",
            run_git=run_git,
            hub_lookup=fake_hub_lookup,
        )

        # hub_name should be populated from the lookup
        self.assertEqual(result["hub_name"], "HUB3000")
        self.assertEqual(seen["branch"], "agent/single")


if __name__ == "__main__":
    unittest.main()
