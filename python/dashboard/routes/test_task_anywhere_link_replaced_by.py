"""Route test: POST /api/task-anywhere/<id>/link accepts kind 'replaced-by'.

Uses a temporary queue and the Flask test client; the live queue is never read or written.
"""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import app as dash_app  # noqa: E402
import branch_projects  # noqa: E402

OLD = "HUB0001-05-old"
NEW = "HUB0001-06-new"


class ReplacedByLinkRouteTests(unittest.TestCase):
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

    def test_replaced_by_kind_is_accepted_and_recorded(self):
        (self.qdir / "pending" / f"{OLD}.json").write_text(
            json.dumps({"id": OLD, "title": OLD, "history": []}), encoding="utf-8")
        resp = self.client.post(
            f"/api/task-anywhere/{OLD}/link",
            json={"kind": "replaced-by", "taskId": NEW, "by": "test"},
        )
        self.assertNotEqual(resp.status_code, 400, resp.get_data(as_text=True))
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        body = resp.get_json()
        self.assertTrue(body["added"])
        saved = json.loads((self.qdir / "pending" / f"{OLD}.json").read_text(encoding="utf-8"))
        self.assertIn(("replaced-by", NEW), [(l["kind"], l["taskId"]) for l in saved["links"]])


if __name__ == "__main__":
    unittest.main()
