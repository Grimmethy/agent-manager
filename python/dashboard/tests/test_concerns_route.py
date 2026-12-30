import datetime
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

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

    TODAY = "2026-12-30"

    def _file(self):
        made = self.client.post("/api/concerns", json={"title": "Daily thing", "body": "Facts."})
        self.assertEqual(made.status_code, 201)
        return made.get_json()["id"]

    def _seed_daily(self, concern_id, at=None):
        path = Path(self.tmp.name) / "queue" / "pending" / f"{concern_id}.json"
        record = json.loads(path.read_text())
        record["concern"]["checkDaily"] = True
        if at:
            record["concern"]["log"].append({"at": at, "by": "person", "action": "daily", "on": True})
        path.write_text(json.dumps(record))
        return record["concern"]["filedAt"]

    def _card(self, concern_id, today):
        with mock.patch("routes.concerns.today_iso", return_value=today):
            cards = self.client.get("/api/concerns").get_json()["concerns"]
        return next(c for c in cards if c["id"] == concern_id)

    def test_the_page_shows_a_check_daily_switch(self):
        page = self.client.get("/concerns").data
        self.assertIn(b"Check daily", page)
        self.assertNotIn(b"Daily check-in", page)

    def test_daily_on_then_off_returns_the_updated_card(self):
        concern_id = self._file()
        utc_today = datetime.datetime.now(datetime.timezone.utc).date().isoformat()
        with mock.patch("routes.concerns.today_iso", return_value=utc_today):
            on = self.client.post(f"/api/concerns/{concern_id}/act", json={"action": "daily", "on": True})
            self.assertEqual(on.status_code, 200, on.get_data(as_text=True))
            body = on.get_json()
            self.assertIs(body["daily"], True)
            self.assertIsNone(body["refusal"])
            self.assertEqual(body["checkin_line"], "checked daily")
            off = self.client.post(f"/api/concerns/{concern_id}/act", json={"action": "daily", "on": False})
            self.assertEqual(off.status_code, 200, off.get_data(as_text=True))
            body = off.get_json()
            self.assertIs(body["daily"], False)
            self.assertIsNone(body["checkin_line"])

    def test_check_in_line_says_checked_daily_when_checked_today(self):
        concern_id = self._file()
        self._seed_daily(concern_id, at=f"{self.TODAY}T09:00:00.000Z")
        card = self._card(concern_id, self.TODAY)
        self.assertEqual(card["checkin_line"], "checked daily")
        self.assertEqual(card["last_checkin"], self.TODAY)
        self.assertIs(card["daily"], True)

    def test_check_in_line_gives_the_date_of_the_last_check_in(self):
        concern_id = self._file()
        self._seed_daily(concern_id, at="2026-12-28T09:00:00.000Z")
        card = self._card(concern_id, self.TODAY)
        self.assertEqual(card["checkin_line"], "last check-in 2026-12-28")
        self.assertEqual(card["last_checkin"], "2026-12-28")

    def test_check_in_line_says_no_check_in_since_the_filed_date(self):
        concern_id = self._file()
        filed = self._seed_daily(concern_id)
        card = self._card(concern_id, self.TODAY)
        self.assertEqual(card["checkin_line"], f"no check-in since {filed[:10]}")
        self.assertIsNone(card["last_checkin"])

    def test_a_refused_switch_returns_the_reason_in_words(self):
        concern_id = self._file()
        resp = self.client.post(f"/api/concerns/{concern_id}/act", json={"action": "daily", "on": "yes"})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        body = resp.get_json()
        self.assertEqual(body["id"], concern_id)
        self.assertEqual(body["refusal"], "daily must be true or false")
        self.assertIs(body["daily"], False)


if __name__ == "__main__":
    unittest.main()
