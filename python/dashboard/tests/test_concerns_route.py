import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from flask import Flask  # noqa: E402

from routes.concerns import concerns_bp  # noqa: E402


class ConcernsRouteTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.saved = dict(os.environ)
        os.environ["AGENT_MANAGER_CONCERNS_DIR"] = self.tmp.name
        os.environ["AGENT_MANAGER_DISPATCH_ENQUEUE"] = "off"
        app = Flask(__name__, template_folder=str(Path(__file__).resolve().parents[1] / "templates"))
        app.register_blueprint(concerns_bp)
        self.client = app.test_client()

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self.saved)
        self.tmp.cleanup()

    def test_page_file_list_and_hand_off(self):
        self.assertIn(b"File a concern", self.client.get("/concerns").data)
        made = self.client.post("/api/concerns", json={"title": "A thing", "body": "Facts."})
        self.assertEqual(made.status_code, 201)
        concern_id = made.get_json()["id"]
        acted = self.client.post(f"/api/concerns/{concern_id}/act",
                                 json={"action": "hand", "role": "developer", "reason": "code"})
        self.assertEqual(acted.get_json(), {"id": concern_id, "state": "waiting", "role": "developer"})
        listed = self.client.get("/api/concerns").get_json()
        self.assertEqual([c["role"] for c in listed["concerns"]], ["developer"])
        self.assertIn("ceo", [r["id"] for r in listed["roles"]])

    def test_a_refused_action_says_why(self):
        bad = self.client.post("/api/concerns", json={"title": "", "body": "x"})
        self.assertEqual(bad.status_code, 400)
        self.assertIn("title is required", bad.get_json()["error"])
        self.assertEqual(self.client.post("/api/concerns", data="x").status_code, 400)


if __name__ == "__main__":
    unittest.main()
