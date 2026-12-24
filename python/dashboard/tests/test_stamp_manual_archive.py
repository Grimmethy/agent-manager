"""Tests for app._stamp_manual_archive: adhoc give-up stamping and recorded refusals.

Run from python/dashboard with: python3 -m unittest tests.test_stamp_manual_archive -v
"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import app  # noqa: E402


def _write_record(folder: Path, task_id: str, data) -> Path:
    p = folder / f"{task_id}.json"
    p.write_text(data if isinstance(data, str) else json.dumps(data), encoding="utf-8")
    return p


class StampManualArchiveTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.folder = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def _read(self, p: Path) -> dict:
        return json.loads(p.read_text(encoding="utf-8"))

    def test_adhoc_archive_stamps_abandoned_with_reason(self):
        p = _write_record(self.folder, "adhoc-1", {"id": "adhoc-1", "history": []})
        ok = app._stamp_manual_archive(p, "adhoc", "no longer needed")
        self.assertTrue(ok)
        data = self._read(p)
        self.assertEqual(data["terminalDisposition"], "abandoned")
        self.assertEqual(data["manualArchive"]["reason"], "no longer needed")
        self.assertEqual(data["manualArchive"]["from"], "adhoc")

    def test_refusal_records_history_event(self):
        cases = [
            ("not-give-up-state", "done", {"id": "t", "history": []}),
            ("already-terminal", "adhoc", {"id": "t", "history": [], "terminalDisposition": "done"}),
            ("already-abandoned", "adhoc", {"id": "t", "history": [], "terminalDisposition": "abandoned"}),
        ]
        for refusal, state, record in cases:
            with self.subTest(refusal=refusal):
                p = _write_record(self.folder, f"case-{refusal}", record)
                ok = app._stamp_manual_archive(p, state, "why")
                self.assertFalse(ok)
                refused = [h for h in self._read(p)["history"] if h.get("stage") == "refused"]
                self.assertEqual(len(refused), 1)
                entry = refused[0]
                self.assertEqual(entry["refusal"], refusal)
                self.assertEqual(entry["from"], state)
                self.assertEqual(entry["reason"], "why")
                self.assertTrue(entry["at"])

    def test_unreadable_record_refusal_is_logged(self):
        p = _write_record(self.folder, "broken-1", "not json {")
        with self.assertLogs(app.logger, level="ERROR") as cm:
            ok = app._stamp_manual_archive(p, "adhoc", "why")
        self.assertFalse(ok)
        joined = "\n".join(cm.output)
        self.assertIn("unreadable-record", joined)
        self.assertIn("broken-1", joined)
        self.assertIn("adhoc", joined)

    def test_adhoc_with_prior_done_disposition_not_silently_dropped(self):
        p = _write_record(self.folder, "adhoc-done", {"id": "adhoc-done", "history": [], "terminalDisposition": "done"})
        ok = app._stamp_manual_archive(p, "adhoc", "why")
        self.assertFalse(ok)
        data = self._read(p)
        refused = [h for h in data["history"] if h.get("stage") == "refused"]
        self.assertEqual(len(refused), 1)
        self.assertEqual(refused[0]["existingDisposition"], "done")
        self.assertEqual(data["terminalDisposition"], "done")


if __name__ == "__main__":
    unittest.main()
