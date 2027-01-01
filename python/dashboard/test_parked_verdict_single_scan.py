"""One branch-list build scans git once, even when a parked verdict's branch is gone.

Run: cd python/dashboard && python3 -m unittest test_parked_verdict_single_scan
"""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402
import branch_verdicts_pending as bvp  # noqa: E402


class ParkedVerdictSingleScanTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.q = Path(self.tmp.name) / "queue"
        self.q.mkdir()
        self.listed = []
        self.calls = 0

        def fake_uncached(force_fetch=True, repo_root=None, pipeline_dir=None, fetch_timeout=30):
            # Simulates one build: the rows are stored through the same path the real build uses.
            self.calls += 1
            rows = [dict(r) for r in self.listed]
            app._store_branch_list(rows)
            return rows

        patches = [
            mock.patch.object(app, "queue_dir", return_value=self.q),
            mock.patch.object(app, "get_active_repo_root", return_value=Path(self.tmp.name)),
            mock.patch.object(app, "_list_unmerged_branches_uncached", side_effect=fake_uncached),
            mock.patch.object(app, "_run_git", side_effect=RuntimeError("no git in test")),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        with app._branch_cache_lock:
            app._branch_cache.update({"at": 0, "branches": None, "filled": False})

    def test_parked_verdict_for_gone_branch_costs_one_scan(self):
        bvp.store_pending_verdict(str(self.q), "agent/gone-branch", "sha-gone", "merge", [], "manual")
        self.listed = [{"branch": "agent/other", "headSha": "sha-other"}]

        app.list_unmerged_branches(force=True)

        self.assertEqual(self.calls, 1)
        self.assertIsNotNone(bvp.get_pending_verdict(str(self.q), "agent/gone-branch"))

    def test_parked_verdict_for_listed_branch_applied_in_same_build(self):
        bvp.store_pending_verdict(str(self.q), "agent/feature-x", "sha-x", "merge", [], "manual")
        self.listed = [{"branch": "agent/feature-x", "headSha": "sha-x"}]

        app.list_unmerged_branches(force=True)

        self.assertEqual(self.calls, 1)
        self.assertIsNone(bvp.get_pending_verdict(str(self.q), "agent/feature-x"))


if __name__ == "__main__":
    unittest.main()
