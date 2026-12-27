"""Cursor pagination for the completed-tasks log must always advance and return every row once,
including when several done/ files share an identical mtime.

Run: .venv/bin/python -m pytest python/dashboard/test_chat_cursor_pagination.py
"""
import json
import os
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402

BASE_TS = 1_700_000_000.0


class CursorPaginationTest(unittest.TestCase):
    def setUp(self):
        self._tmp = TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.queue = Path(self._tmp.name) / "queue"
        (self.queue / "done").mkdir(parents=True)
        for p in (
            mock.patch.object(app, "queue_dir", return_value=self.queue),
            mock.patch.object(app, "_add_chat_completed_rows", lambda results, before_ts, budget: None),
        ):
            p.start()
            self.addCleanup(p.stop)
        self.client = app.app.test_client()

    def make_task(self, name, mtime):
        path = self.queue / "done" / f"{name}.json"
        # Same history 'at' on every task: the old fallback would have used this as the cursor.
        path.write_text(json.dumps({
            "id": name,
            "history": [{"stage": "approved", "at": "2020-01-01T00:00:00Z"}],
        }))
        os.utime(path, (mtime, mtime))

    def page_all(self, limit, max_requests=10):
        seen, cursor = [], None
        for _ in range(max_requests):
            rows, cursor = app._scan_recently_completed_tasks(limit, before_iso=cursor)
            seen.extend(r["taskId"] for r in rows)
            if not cursor:
                return seen, True
        return seen, False

    def test_identical_mtime_pages_terminate_and_return_each_task_once(self):
        for name in ("t1", "t2", "t3", "t4", "t5"):
            self.make_task(name, BASE_TS)
        seen, finished = self.page_all(limit=2)
        self.assertTrue(finished, "pagination did not terminate within 10 requests")
        self.assertEqual(sorted(seen), ["t1", "t2", "t3", "t4", "t5"])

    def test_distinct_mtimes_pages_return_each_task_once(self):
        for i in range(5):
            self.make_task(f"d{i}", BASE_TS + i)
        seen, finished = self.page_all(limit=2)
        self.assertTrue(finished)
        self.assertEqual(len(seen), len(set(seen)))
        self.assertEqual(sorted(seen), [f"d{i}" for i in range(5)])

    def test_route_stops_when_cursor_does_not_change(self):
        with mock.patch.object(app, "_scan_recently_completed_tasks",
                               return_value=([{"taskId": "x"}], "CUR")):
            data = self.client.get("/api/tasks/completed?limit=1&before=CUR").get_json()
        self.assertIsNone(data["nextCursor"])
        self.assertEqual(data["tasks"], [{"taskId": "x"}])


if __name__ == "__main__":
    unittest.main()
