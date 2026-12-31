"""Archive requires a reason (HUB0907 3/3).

The archive route refuses with 400 when the body has no 'reason' and no 'reasonCode'.
With a reason the archive succeeds, stamps it on the record's manualArchive block,
and appends it to the last history event's detail.

Run: .venv/bin/python -m unittest python.dashboard.test_task_archive_reason -v
"""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402


class TestArchiveRequiresReason(unittest.TestCase):
    def setUp(self):
        self.pipe = Path(tempfile.mkdtemp())
        self.q = self.pipe / "queue"
        self.client = app.app.test_client()
        p = mock.patch.object(app, "queue_dir", return_value=self.q)
        p.start()
        self.addCleanup(p.stop)

    def put(self, state, task_id, **extra):
        d = self.q / state
        d.mkdir(parents=True, exist_ok=True)
        rec = {"id": task_id, "source": "test", "status": "pending", "history": [{"stage": "created", "at": "x"}], **extra}
        (d / f"{task_id}.json").write_text(json.dumps(rec))

    def archived(self, task_id):
        return json.loads((self.q / "done" / "_archived_no_action" / f"{task_id}.json").read_text())

    def test_archive_without_reason_returns_400(self):
        """Archive with no reason and no reasonCode is refused."""
        self.put("blocked", "r-1", blockedReason="x")
        r = self.client.post("/api/task/blocked/r-1/archive")
        self.assertEqual(r.status_code, 400)
        error = r.get_json()["error"]
        self.assertIn("archive requires a reason", error)
        self.assertIn("reasonCode", error)
        self.assertIn("reason", error)
        # Task is not moved
        self.assertTrue((self.q / "blocked" / "r-1.json").exists())
        self.assertFalse((self.q / "done" / "_archived_no_action" / "r-1.json").exists())

    def test_archive_with_reason_stores_it_on_history(self):
        """Archive with a reason stores it on manualArchive and history."""
        self.put("blocked", "r-2", blockedReason="x")
        r = self.client.post("/api/task/blocked/r-2/archive", json={"reason": "duplicate of home copy"})
        self.assertEqual(r.status_code, 200)
        rec = self.archived("r-2")
        # Reason is stored on the manualArchive block
        self.assertEqual(rec["manualArchive"]["reason"], "duplicate of home copy")
        # ReasonCode defaults to MANUAL when only reason is provided
        self.assertEqual(rec["reasonCode"], "MANUAL")
        self.assertEqual(rec["manualArchive"]["reasonCode"], "MANUAL")
        # History event includes the reason
        last_hist = rec["history"][-1]
        self.assertEqual(last_hist["stage"], "abandoned")
        self.assertIn("duplicate of home copy", last_hist["detail"])
        # Task is moved
        self.assertFalse((self.q / "blocked" / "r-2.json").exists())
        self.assertTrue((self.q / "done" / "_archived_no_action" / "r-2.json").is_file())

    def test_archive_with_reason_code_also_works(self):
        """Archive with reasonCode (no free text) also succeeds."""
        self.put("blocked", "r-3", blockedReason="x")
        r = self.client.post("/api/task/blocked/r-3/archive", json={"reasonCode": "STALLED"})
        self.assertEqual(r.status_code, 200)
        rec = self.archived("r-3")
        self.assertEqual(rec["reasonCode"], "STALLED")
        self.assertEqual(rec["manualArchive"]["reasonCode"], "STALLED")
        # No free text reason
        self.assertIsNone(rec["manualArchive"]["reason"])

    def test_archive_with_both_reason_and_code_stores_both(self):
        """Archive with both reason and reasonCode stores both."""
        self.put("blocked", "r-4", blockedReason="x")
        r = self.client.post("/api/task/blocked/r-4/archive", json={"reason": "replaced by HUB0001", "reasonCode": "INFRA_ERROR"})
        self.assertEqual(r.status_code, 200)
        rec = self.archived("r-4")
        self.assertEqual(rec["reasonCode"], "INFRA_ERROR")
        self.assertEqual(rec["manualArchive"]["reason"], "replaced by HUB0001")
        self.assertEqual(rec["manualArchive"]["reasonCode"], "INFRA_ERROR")


if __name__ == "__main__":
    unittest.main()
