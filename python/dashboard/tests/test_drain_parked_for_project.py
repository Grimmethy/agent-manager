"""drain_parked_for_project: a project's parked verdicts attach once, and a failed attach is retried on the next listing."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

DASHBOARD = Path(__file__).resolve().parents[1]
if str(DASHBOARD) not in sys.path:
    sys.path.insert(0, str(DASHBOARD))

import app  # noqa: E402
import branch_verdicts  # noqa: E402
import branch_verdicts_pending as bvp  # noqa: E402

SHA = "a" * 40
BRANCH = "agent/drain-1"


def _rows():
    return [{"branch": BRANCH, "headSha": SHA}]


class DrainParkedForProjectTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.repo = self.root / "repo"
        self.repo.mkdir()
        self.qdir = self.root / "queue"
        self.qdir.mkdir()
        self.project = {"repo_root": str(self.repo), "qdir": str(self.qdir)}
        bvp.store_pending_verdict(self.qdir, BRANCH, SHA, "merge", ["parked evidence"], "worker")
        self.pending = self.qdir / bvp.PENDING_DIR / (BRANCH.replace("/", "_") + ".json")
        # enrichment reads the hub provider; it is not under test here
        enrich = mock.patch.object(branch_verdicts, "enrich_branches_with_verdicts")
        self.enrich = enrich.start()
        self.addCleanup(enrich.stop)

    def tearDown(self):
        self._tmp.cleanup()

    def test_remove_that_fails_still_records_the_verdict_exactly_once(self):
        rows = _rows()
        with mock.patch.object(bvp, "remove_pending_verdict", return_value=False), \
                mock.patch.object(branch_verdicts, "record_verdict") as record:
            app.drain_parked_for_project(self.project, rows)
            app.drain_parked_for_project(self.project, rows)
        self.assertEqual(record.call_count, 1)
        self.assertEqual(rows, _rows())

    def test_a_failed_record_is_written_on_the_parked_record_rows_are_kept_and_the_next_listing_retries(self):
        rows = _rows()
        with mock.patch.object(branch_verdicts, "record_verdict", side_effect=RuntimeError("boom")):
            out = app.drain_parked_for_project(self.project, rows)
        self.assertIs(out, rows)
        self.assertEqual(rows, _rows())
        self.assertTrue(self.pending.exists())
        self.assertIn("drainError", json.loads(self.pending.read_text()))

        with mock.patch.object(branch_verdicts, "record_verdict") as record:
            app.drain_parked_for_project(self.project, rows)
        record.assert_called_once()
        self.assertFalse(self.pending.exists())

    def test_nothing_parked_returns_the_rows_unchanged(self):
        self.pending.unlink()
        rows = _rows()
        with mock.patch.object(branch_verdicts, "record_verdict") as record:
            self.assertIs(app.drain_parked_for_project(self.project, rows), rows)
        record.assert_not_called()


if __name__ == "__main__":
    unittest.main()
