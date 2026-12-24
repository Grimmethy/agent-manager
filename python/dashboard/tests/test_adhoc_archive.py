"""Adhoc archive (Reject) tests.

Route tests (ROUTE): the real POST /api/task/adhoc/<id>/archive handler runs through Flask's test
client. app.queue_dir is patched to a temp queue tree, so no live queue is read or written.

UI tests (SOURCE): these read concepts-and-adhoc-tab.js and queue-tab.js and check for strings.
They are source-string checks, NOT rendered-HTML tests. No JS test runner exists in this package,
so the click handlers and the confirm dialog are not executed.

Run: python3 -I python/dashboard/tests/test_adhoc_archive.py
"""
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

DASH = Path(__file__).resolve().parents[1]
JS = DASH / "static" / "js"
sys.path.insert(0, str(DASH))


def _task(task_id, state, title="t"):
    return {"id": task_id, "title": title, "state": state, "status": state}


class AdhocArchiveRouteTests(unittest.TestCase):
    """ROUTE: exercises the real archive handler against a temp queue tree."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="adhoc-archive-"))
        self.q = self.tmp / "queue"
        for sub in ("adhoc", "pending", "done/_archived_no_action", "review", "drafting", "blocked"):
            (self.q / sub).mkdir(parents=True, exist_ok=True)
        import app as dash_app
        self.app = dash_app.app
        self.app.config["TESTING"] = True
        self.client = self.app.test_client()
        self.patch = mock.patch.object(dash_app, "queue_dir", lambda: self.q)
        self.patch.start()

    def tearDown(self):
        self.patch.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _write(self, folder, task_id, data):
        (self.q / folder / f"{task_id}.json").write_text(json.dumps(data), encoding="utf-8")

    def _post(self, task_id, body=None):
        return self.client.post(f"/api/task/adhoc/{task_id}/archive", json=body or {})

    def test_archive_adhoc_moves_to_no_action_with_abandoned_and_reason(self):
        self._write("adhoc", "HUB9-A", _task("HUB9-A", "adhoc"))
        resp = self._post("HUB9-A", {"reason": "not worth doing"})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        self.assertFalse((self.q / "adhoc" / "HUB9-A.json").exists())
        moved = self.q / "done" / "_archived_no_action" / "HUB9-A.json"
        self.assertTrue(moved.is_file())
        data = json.loads(moved.read_text(encoding="utf-8"))
        self.assertEqual(data["terminalDisposition"], "abandoned")
        self.assertEqual(data["manualArchive"]["from"], "adhoc")
        self.assertEqual(data["manualArchive"]["reason"], "not worth doing")

    def test_unknown_id_404_names_id_and_queue(self):
        resp = self._post("NOPE-1")
        self.assertEqual(resp.status_code, 404)
        body = resp.get_data(as_text=True)
        self.assertIn("NOPE-1", body)
        self.assertIn("adhoc", body)

    def test_same_id_in_another_queue_is_refused_and_both_copies_intact(self):
        # Same id in pending/ and adhoc/: the ambiguous lookup refuses rather than guessing.
        self._write("adhoc", "HUB9-B", _task("HUB9-B", "adhoc"))
        self._write("pending", "HUB9-B", _task("HUB9-B", "pending"))
        resp = self._post("HUB9-B", {"reason": "x"})
        self.assertEqual(resp.status_code, 409, resp.get_data(as_text=True))
        self.assertTrue((self.q / "adhoc" / "HUB9-B.json").is_file())
        self.assertTrue((self.q / "pending" / "HUB9-B.json").is_file())
        self.assertFalse((self.q / "done" / "_archived_no_action" / "HUB9-B.json").exists())

    def test_dependents_are_reported_and_archive_still_succeeds(self):
        # A pending task waits on HUB9-C. Archiving HUB9-C still succeeds and reports the dependent.
        self._write("adhoc", "HUB9-C", _task("HUB9-C", "adhoc"))
        waiter = _task("HUB9-D", "pending")
        waiter["dependsOn"] = ["HUB9-C"]
        self._write("pending", "HUB9-D", waiter)
        resp = self._post("HUB9-C", {"reason": "not worth doing", "dependents": "release"})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        data = resp.get_json()
        self.assertIn("HUB9-D", data.get("dependents", []))
        self.assertTrue(data.get("dependentsReleased"))
        self.assertTrue((self.q / "done" / "_archived_no_action" / "HUB9-C.json").is_file())
        self.assertTrue((self.q / "pending" / "HUB9-D.json").is_file())


class AdhocRejectUiSourceTests(unittest.TestCase):
    """SOURCE: string checks on the Adhoc tab and postTaskAction. Not rendered-HTML tests."""

    def setUp(self):
        self.tab = (JS / "concepts-and-adhoc-tab.js").read_text(encoding="utf-8")
        self.queue = (JS / "queue-tab.js").read_text(encoding="utf-8")

    def test_reject_button_is_rendered_with_archive_action(self):
        self.assertIn('data-action="archive"', self.tab)
        self.assertIn("data-adhoc-reject=", self.tab)
        self.assertIn("wireAdhocRejectButtons", self.tab)

    def test_reject_send_submits_archive_with_reason(self):
        # The optional reason box comes from the shared rejectBoxHtml; Send posts 'adhoc' + 'archive'.
        self.assertIn("rejectBoxHtml(id)", self.tab)
        self.assertIn("postTaskAction('adhoc', id, 'archive'", self.tab)
        self.assertIn("rejectBody(reason)", self.tab)

    def test_adhoc_branch_posts_to_adhoc_archive_url_with_project(self):
        self.assertIn("/api/task/adhoc/", self.queue)
        self.assertIn("?project=${encodeURIComponent(project)}", self.queue)

    def test_dependents_warning_is_in_confirm_text(self):
        # Source check only: the warning text is built into the confirm message, not run here.
        self.assertIn("wait on '${id}' and keep waiting", self.tab)
        self.assertIn("dependents", self.tab)


if __name__ == "__main__":
    unittest.main()
