"""Parked-verdict metadata: parkedAt and waitingFor are captured at park time.

Uses temp directories only; no live queue or project is touched.
"""
import json
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path

# Add the dashboard dir to path so we can import the module under test
sys.path.insert(0, str(Path(__file__).parent.parent))

import branch_verdicts_pending as bvp  # noqa: E402

WAITING_KEYS = {"project", "scanState", "scanSince", "done", "total"}
RECORD_KEYS = {"branch", "headSha", "verdict", "reasons", "source", "parkedAt", "waitingFor"}


class ParkedMetadataTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.qdir = tmp.name

    def test_new_record_has_parked_at_and_waiting_for(self):
        scan = {"pending": [{"label": "proj", "state": "pending", "startedAt": None}], "errors": []}
        bvp.store_pending_verdict(self.qdir, "agent/x", "abc", "merge", [], "manual",
                                  _scan_status=scan, _project="proj")
        rec = bvp.get_pending_verdict(self.qdir, "agent/x")
        datetime.fromisoformat(rec["parkedAt"])
        self.assertEqual(set(rec["waitingFor"]), WAITING_KEYS)
        self.assertEqual(rec["waitingFor"]["project"], "proj")
        self.assertEqual(rec["waitingFor"]["scanState"], "pending")
        self.assertIsNone(rec["waitingFor"]["scanSince"])
        self.assertIsNone(rec["waitingFor"]["done"])
        self.assertIsNone(rec["waitingFor"]["total"])

    def test_record_shape_is_old_fields_plus_two(self):
        bvp.store_pending_verdict(self.qdir, "agent/x", "abc", "merge", [], "manual")
        rec = bvp.get_pending_verdict(self.qdir, "agent/x")
        self.assertEqual(set(rec), RECORD_KEYS)

    def test_no_scan_status_gives_all_none_waiting_for(self):
        bvp.store_pending_verdict(self.qdir, "agent/y", "abc", "merge", [], "manual")
        rec = bvp.get_pending_verdict(self.qdir, "agent/y")
        self.assertEqual(rec["waitingFor"], dict.fromkeys(WAITING_KEYS))

    def test_old_record_loads_with_none_fields(self):
        pdir = Path(self.qdir) / bvp.PENDING_DIR
        pdir.mkdir(parents=True)
        (pdir / "agent_old.json").write_text(json.dumps(
            {"branch": "agent/old", "headSha": "abc", "verdict": "merge", "reasons": [], "source": "manual"}))
        rec = bvp.get_pending_verdict(self.qdir, "agent/old")
        self.assertIsNone(rec["parkedAt"])
        self.assertIsNone(rec["waitingFor"])
        listed = bvp.list_pending_verdicts(self.qdir)
        self.assertEqual(len(listed), 1)
        self.assertIsNone(listed[0]["parkedAt"])
        self.assertIsNone(listed[0]["waitingFor"])


if __name__ == "__main__":
    unittest.main()
