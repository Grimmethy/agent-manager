"""_build_unmerged_branch_list progress recording (branch-scan progress chain, step 2).

Fake git runner, injected clock. Each test uses the same fake repo root and clears it first.
"""
import os
import pathlib
import sys
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import app  # noqa: E402
import branch_scan_progress as bsp  # noqa: E402

ROOT = os.path.join(os.sep, "fake-repo-for-progress-tests")
PROOT = pathlib.Path(ROOT)
RAW = "\n".join([
    "refs/a\tsha1\t2026-01-01T00:00:00+00:00\tsubj a",
    "",
    "refs/b\tsha2\t2026-01-02T00:00:00+00:00\tsubj b",
    "refs/c\tsha3\t2026-01-03T00:00:00+00:00\tsubj c",
])


def fake_git(args, repo_root, **kw):
    if args[0] == "for-each-ref":
        return RAW
    if args[0] == "rev-parse":
        return "base\n"
    return ""


class ScanTests(unittest.TestCase):
    def setUp(self):
        patches = [
            mock.patch.object(app, "_run_git", side_effect=fake_git),
            mock.patch.object(app, "_detect_main_branch", return_value="main"),
            mock.patch.object(app.branch_git_memo, "take_delta", return_value={"hits": 0, "misses": 0}),
            mock.patch.object(app, "partition_held_hub_branches", side_effect=lambda b: (b, [])),
            mock.patch.object(app, "_annotate_hub_sibling_conflicts", return_value=None),
            mock.patch.object(app, "get_hub_data_provider"),
            mock.patch("branch_verdicts.enrich_branches_with_verdicts", return_value=None),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        bsp.set_clock(lambda: 100.0)
        self.addCleanup(bsp.set_clock, time.time)

    def scan(self, row_fn):
        with mock.patch.object(app, "_build_branch_row", side_effect=row_fn):
            return app._build_unmerged_branch_list(repo_root=ROOT, pipeline_dir=None, fetch_timeout=30)

    def test_normal_scan_counts_every_branch(self):
        seen = []

        def row(repo_root, pipeline_dir, qdir, main, base, memo, full_ref, head, pushed, subject):
            seen.append(bsp.snapshot(PROOT))
            if full_ref == "refs/b":
                return None  # skipped: still counted as done
            return {"branch": full_ref, "pushedAt": pushed}

        out = self.scan(row)
        self.assertEqual([b["branch"] for b in out], ["refs/a", "refs/c"])
        self.assertEqual(seen[0]["total"], 3)
        self.assertEqual(seen[0]["step"], "checking branches")
        last = bsp.last(PROOT)
        self.assertEqual((last["result"], last["done"], last["total"], last["error"]), ("ok", 3, 3, None))
        self.assertEqual((last["reused"], last["fresh"]), (0, 0))

    def test_scan_stopped_halfway_keeps_error_and_logs_once(self):
        seen = []

        def row(repo_root, pipeline_dir, qdir, main, base, memo, full_ref, head, pushed, subject):
            if full_ref == "refs/b":
                seen.append(bsp.snapshot(PROOT))
                raise RuntimeError("boom")
            return {"branch": full_ref, "pushedAt": pushed}

        with self.assertLogs("branch_scan_progress", level="INFO") as logs:
            with self.assertRaises(RuntimeError):
                self.scan(row)
        self.assertEqual(seen[0]["done"], 1)
        self.assertEqual(seen[0]["total"], 3)
        self.assertEqual(seen[0]["step"], "checking branches")
        last = bsp.last(PROOT)
        self.assertEqual(last["result"], "error")
        self.assertIn("boom", last["error"])
        self.assertEqual((last["done"], last["total"]), (2, 3))
        self.assertEqual(len([line for line in logs.output if "branch scan " in line]), 1)

    def test_progress_raising_leaves_list_unchanged(self):
        def row(repo_root, pipeline_dir, qdir, main, base, memo, full_ref, head, pushed, subject):
            if full_ref == "refs/b":
                return None
            return {"branch": full_ref, "pushedAt": pushed}

        expected = self.scan(row)
        boom = mock.Mock(side_effect=RuntimeError("progress down"))
        with mock.patch.multiple(bsp, begin=boom, step=boom, total=boom, branch_done=boom, end=boom):
            got = self.scan(row)
        self.assertEqual(got, expected)
        self.assertTrue(boom.called)


if __name__ == "__main__":
    unittest.main()
