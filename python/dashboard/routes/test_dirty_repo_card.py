"""Routes of the dirty-repo card. The node script is stood in for; the routes are the real ones on a small app."""
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent.parent))

from flask import Flask  # noqa: E402
from routes import dirty_repo_card  # noqa: E402

HEADERS = {dirty_repo_card.CSRF_HEADER: dirty_repo_card.CSRF_VALUE}


def _app():
    app = Flask(__name__, template_folder=str(Path(dirty_repo_card.__file__).resolve().parents[1] / "templates"))
    app.register_blueprint(dirty_repo_card.dirty_repo_card_bp)
    return app


class DirtyRepoCardTests(unittest.TestCase):
    def setUp(self):
        self.client = _app().test_client()

    def test_post_without_csrf_header_is_rejected(self):
        with mock.patch.object(dirty_repo_card, "_run") as run:
            res = self.client.post("/api/dirty-repos/stash", json={"repoId": "/r"})
        self.assertEqual(res.status_code, 403)
        run.assert_not_called()

    def test_unknown_repo_is_404(self):
        with mock.patch.object(dirty_repo_card, "_run", return_value={"ok": False, "error": "unknown repo", "notFound": True}):
            res = self.client.post("/api/dirty-repos/commit", json={"repoId": "/nope"}, headers=HEADERS)
        self.assertEqual(res.status_code, 404)

    def test_unknown_action_and_bad_body(self):
        self.assertEqual(self.client.post("/api/dirty-repos/discard", json={"repoId": "/r"}, headers=HEADERS).status_code, 404)
        self.assertEqual(self.client.post("/api/dirty-repos/stash", json={}, headers=HEADERS).status_code, 400)

    def test_action_success_passes_only_the_repo_id(self):
        with mock.patch.object(dirty_repo_card, "_run", return_value={"ok": True, "message": "done"}) as run:
            res = self.client.post("/api/dirty-repos/requeue", json={"repoId": "/r", "x": 1}, headers=HEADERS)
        self.assertEqual(res.status_code, 200)
        run.assert_called_once_with("requeue", {"repoId": "/r"})

    def test_card_has_three_buttons_and_no_discard(self):
        html = self.client.get("/dirty-repos-card").get_data(as_text=True)
        for word in ("Stash", "Commit", "Requeue blocked"):
            self.assertIn(word, html)
        self.assertNotIn("Discard", html)
        self.assertNotIn("set" + "Interval", html)


if __name__ == "__main__":
    unittest.main()
