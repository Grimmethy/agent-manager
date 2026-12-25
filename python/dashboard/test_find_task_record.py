"""Tests for _find_task_record_anywhere: active-location precedence over archives,
conflict on multiple active copies, and logging of conflicts and archive fallbacks.

Run: .venv/bin/python -m unittest python.dashboard.test_find_task_record -v
"""
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402


def _mkqueue(root: Path):
    for s in ("done", "pending", "drafting/lane-a", "done/_archived/2026-01",
              "done/_archived_no_action", "done/_superseded", "coordinating"):
        (root / "queue" / s).mkdir(parents=True, exist_ok=True)
    return root / "queue"


def _write(qdir, sub, obj):
    (qdir / sub / f"{obj['id']}.json").write_text(json.dumps(obj))


class TestFindTaskRecordAnywhere(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.q = _mkqueue(Path(self.tmp.name))

    def tearDown(self):
        self.tmp.cleanup()

    def test_live_drafting_copy_beats_stale_archive(self):
        _write(self.q, "done/_archived/2026-01", {"id": "T-1", "status": "archived"})
        _write(self.q, "drafting/lane-a", {"id": "T-1", "status": "drafting"})
        data, state = app._find_task_record_anywhere(self.q, "T-1")
        self.assertEqual(state, "drafting")
        self.assertEqual(data["status"], "drafting")

    def test_two_active_copies_raise_conflict(self):
        _write(self.q, "pending", {"id": "T-2"})
        _write(self.q, "drafting/lane-a", {"id": "T-2"})
        with self.assertLogs(level="WARNING") as cm:
            with self.assertRaises(app.TaskLookupConflict) as ctx:
                app._find_task_record_anywhere(self.q, "T-2")
        self.assertIn("pending", str(ctx.exception))
        self.assertIn("drafting", str(ctx.exception))
        self.assertTrue(any("conflict" in m for m in cm.output))

    def test_archive_only_resolves_and_logs_fallback(self):
        _write(self.q, "done/_archived/2026-01", {"id": "T-3"})
        with self.assertLogs(level="INFO") as cm:
            data, state = app._find_task_record_anywhere(self.q, "T-3")
        self.assertEqual(state, "archived")
        self.assertEqual(data["id"], "T-3")
        self.assertTrue(any("archive fallback" in m for m in cm.output))

    def test_missing_id_returns_none(self):
        self.assertEqual(app._find_task_record_anywhere(self.q, "T-9"), (None, None))


if __name__ == "__main__":
    unittest.main()
