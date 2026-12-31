"""Manual archive stamps a reasonCode on the record (HUB0907 1/2).

reasonCode is OPTIONAL: omitted or null -> stamped 'MANUAL'. A supplied value must be one of
VALID_ARCHIVE_REASONS (routes/task.py); anything else is refused with 400 before the task moves.

Run: .venv/bin/python -m unittest python.dashboard.test_task_archive_manual -v
"""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402

VALID_CODES = ['STALLED', 'MODEL_FAILURE', 'INFRA_ERROR', 'BUDGET_EXHAUSTED', 'MANUAL']


class TestManualArchiveReasonCode(unittest.TestCase):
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
        rec = {"id": task_id, "source": "arch_review", "status": "pending", "history": [{"stage": "created", "at": "x"}], **extra}
        (d / f"{task_id}.json").write_text(json.dumps(rec))

    def archived(self, task_id):
        return json.loads((self.q / "done" / "_archived_no_action" / f"{task_id}.json").read_text())

    def test_no_reason_code_archives_and_stamps_manual(self):
        self.put("blocked", "m-1", blockedReason="x")
        r = self.client.post("/api/task/blocked/m-1/archive", json={"reason": "hand-done"})
        self.assertEqual(r.status_code, 200)
        rec = self.archived("m-1")
        self.assertEqual(rec["reasonCode"], "MANUAL")
        self.assertEqual(rec["manualArchive"]["reasonCode"], "MANUAL")
        self.assertEqual(rec["terminalDisposition"], "abandoned")

    def test_null_reason_code_defaults_to_manual(self):
        """reasonCode of null still defaults to MANUAL when a reason is provided."""
        self.put("blocked", "m-null")
        r = self.client.post("/api/task/blocked/m-null/archive", json={"reason": "test", "reasonCode": None})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(self.archived("m-null")["reasonCode"], "MANUAL")

    def test_valid_reason_code_is_stamped(self):
        self.put("blocked", "v-1")
        r = self.client.post("/api/task/blocked/v-1/archive", json={"reason": "x", "reasonCode": "STALLED"})
        self.assertEqual(r.status_code, 200)
        rec = self.archived("v-1")
        self.assertEqual(rec["reasonCode"], "STALLED")
        self.assertEqual(rec["manualArchive"]["reasonCode"], "STALLED")

    def test_every_valid_code_is_accepted(self):
        for code in VALID_CODES:
            tid = f"all-{code.lower()}"
            self.put("blocked", tid)
            r = self.client.post(f"/api/task/blocked/{tid}/archive", json={"reasonCode": code})
            self.assertEqual(r.status_code, 200, code)
            self.assertEqual(self.archived(tid)["reasonCode"], code)

    def test_invalid_reason_code_is_400_and_task_is_not_moved(self):
        self.put("blocked", "bad-1")
        src = self.q / "blocked" / "bad-1.json"
        before = src.read_text()
        r = self.client.post("/api/task/blocked/bad-1/archive", json={"reasonCode": "NOPE"})
        self.assertEqual(r.status_code, 400)
        self.assertIn("STALLED", r.get_json()["error"])
        self.assertEqual(r.get_json()["validReasonCodes"], VALID_CODES)
        self.assertTrue(src.exists())
        self.assertEqual(src.read_text(), before)
        self.assertFalse((self.q / "done" / "_archived_no_action" / "bad-1.json").exists())

    def test_already_disposed_task_keeps_its_original_record_unstamped(self):
        self.put("blocked", "d-1", terminalDisposition="superseded")
        self.client.post("/api/task/blocked/d-1/archive", json={"reasonCode": "STALLED"})
        rec = self.archived("d-1")
        self.assertEqual(rec["terminalDisposition"], "superseded")
        self.assertNotIn("reasonCode", rec)


if __name__ == "__main__":
    unittest.main()
