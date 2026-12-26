"""Tests for POST /api/task-anywhere/<id>/depends-on (remove and add paths).

All tests use a temporary queue and the Flask test client; the live queue is never read or written.
"""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

# The dashboard root (python/dashboard) holds app.py; put it on sys.path before importing app.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import app as dash_app  # noqa: E402
import branch_projects  # noqa: E402

WAITING = "HUB0001-04-waiting"
ARCHIVED = "HUB0001-03-archived"
LIVE = "HUB0001-02-live"
UNKNOWN = "HUB0009-99-unknown"


class DependsOnRouteTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.qdir = Path(self._tmp.name)
        (self.qdir / "pending").mkdir()
        self._patches = [
            mock.patch.object(dash_app, "queue_dir", return_value=self.qdir),
            mock.patch.object(dash_app, "get_active_repo_root", return_value=None),
            mock.patch.object(branch_projects, "resolve_scope", return_value=None),
        ]
        for p in self._patches:
            p.start()
        self.client = dash_app.app.test_client()

    def tearDown(self):
        for p in self._patches:
            p.stop()
        self._tmp.cleanup()

    def write_task(self, tid, data):
        (self.qdir / "pending" / f"{tid}.json").write_text(json.dumps(data), encoding="utf-8")

    def read_task(self, tid):
        return json.loads((self.qdir / "pending" / f"{tid}.json").read_text(encoding="utf-8"))

    def waiting(self, depends_on):
        return {"id": WAITING, "title": WAITING, "dependsOn": list(depends_on), "history": []}

    def post(self, body):
        return self.client.post(f"/api/task-anywhere/{WAITING}/depends-on", json=body)

    def test_remove_archived_dependency_returns_200_and_drops_id_with_history(self):
        # The dependency's record is gone (archived), so no live file exists for it.
        self.write_task(WAITING, self.waiting([ARCHIVED]))
        resp = self.post({"taskId": ARCHIVED, "remove": True})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        saved = self.read_task(WAITING)
        self.assertNotIn(ARCHIVED, saved["dependsOn"])
        details = [h.get("detail", "") for h in saved["history"]]
        self.assertTrue(any(f"removed dependsOn {ARCHIVED}" in d for d in details), details)

    def test_remove_live_dependency_still_releases_it(self):
        self.write_task(LIVE, {"id": LIVE, "title": LIVE, "dependsOn": [], "history": []})
        self.write_task(WAITING, self.waiting([LIVE]))
        resp = self.post({"taskId": LIVE, "remove": True})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        saved = self.read_task(WAITING)
        self.assertNotIn(LIVE, saved["dependsOn"])
        details = [h.get("detail", "") for h in saved["history"]]
        self.assertTrue(any(f"removed dependsOn {LIVE}" in d for d in details), details)

    def test_remove_id_not_in_list_with_existing_record_changes_nothing(self):
        self.write_task(LIVE, {"id": LIVE, "title": LIVE, "dependsOn": [], "history": []})
        self.write_task(WAITING, self.waiting([]))
        before = self.read_task(WAITING)
        resp = self.post({"taskId": LIVE, "remove": True})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        after = self.read_task(WAITING)
        self.assertEqual(after["dependsOn"], before["dependsOn"])
        self.assertEqual(after["history"], before["history"])

    def test_remove_id_not_in_list_with_missing_record_is_refused(self):
        self.write_task(WAITING, self.waiting([]))
        before = self.read_task(WAITING)
        resp = self.post({"taskId": UNKNOWN, "remove": True})
        self.assertEqual(resp.status_code, 400, resp.get_data(as_text=True))
        self.assertEqual(self.read_task(WAITING), before)

    def test_add_unknown_id_is_refused_and_file_unchanged(self):
        self.write_task(WAITING, self.waiting([]))
        before = self.read_task(WAITING)
        resp = self.post({"taskId": UNKNOWN})
        self.assertEqual(resp.status_code, 400, resp.get_data(as_text=True))
        self.assertEqual(self.read_task(WAITING), before)


if __name__ == "__main__":
    unittest.main()
