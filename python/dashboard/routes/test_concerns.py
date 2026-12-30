"""Tests for the concerns route's daily switch and check-in fields (python/dashboard/routes/concerns.py).

The node CLI is replaced by an in-memory store, so no live queue is touched. today_iso is fixed to 2026-12-29.
"""
import copy
import json
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from flask import Flask  # noqa: E402

from routes import concerns as routes  # noqa: E402

TODAY = "2026-12-29"
HELD = "concern: not open to change right now (a worker may have it, or it is closed)"


def concern(cid, **extra):
    base = {"id": cid, "title": cid, "body": "", "state": "waiting", "role": "ceo", "where": "pending",
            "filedAt": "2026-12-01T10:00:00Z", "refileCount": 0, "needs": "", "log": [], "parent": "",
            "pieces": [], "premium": False, "checkDaily": False, "lastNoteAt": None, "stuck": ""}
    base.update(extra)
    return base


class CheckinLineTest(unittest.TestCase):
    def test_the_three_states_and_off(self):
        self.assertEqual(routes.checkin_line(True, TODAY, "2026-12-01T10:00:00Z", TODAY), "checked daily")
        self.assertEqual(routes.checkin_line(True, "2026-12-27", "2026-12-01T10:00:00Z", TODAY), "last check-in 2026-12-27")
        self.assertEqual(routes.checkin_line(True, None, "2026-12-01T10:00:00Z", TODAY), "no check-in since 2026-12-01")
        self.assertIsNone(routes.checkin_line(False, "2026-12-27", "2026-12-01T10:00:00Z", TODAY))


class DailyRouteTest(unittest.TestCase):
    def setUp(self):
        self.store = {}
        app = Flask(__name__)
        app.register_blueprint(routes.concerns_bp)
        self.client = app.test_client()
        for patcher in (mock.patch.object(routes, "today_iso", return_value=TODAY),
                        mock.patch.object(routes, "_run", side_effect=self._run)):
            patcher.start()
            self.addCleanup(patcher.stop)

    def _run(self, *args, cli=None, what="concern", pipeline_dir=None):
        command = args[0]
        if command == "roles":
            return []
        if command == "list":
            return copy.deepcopy(list(self.store.values()))
        if command == "act":
            payload = json.loads(args[1])
            record = self.store[payload["id"]]
            decision = payload["decision"]
            if record.get("held"):
                routes.abort(400, description=HELD)
            if not isinstance(decision.get("on"), bool):
                routes.abort(400, description="concern: daily must be true or false")
            record["checkDaily"] = decision["on"]
            record["log"] = record["log"] + [{"at": "2026-12-29T09:00:00Z", "by": "person", "action": "daily", "on": decision["on"]}]
            return {"id": payload["id"]}
        raise AssertionError(command)

    def post(self, cid, body):
        return self.client.post(f"/api/concerns/{cid}/act", json=body)

    def test_switch_on_then_off_returns_the_card_each_time(self):
        self.store["concern-a"] = concern("concern-a")
        resp = self.post("concern-a", {"action": "daily", "on": True})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        card = resp.get_json()
        self.assertIs(card["daily"], True)
        self.assertEqual(card["checkin_line"], "checked daily")
        self.assertIsNone(card["refusal"])
        card = self.post("concern-a", {"action": "daily", "on": False}).get_json()
        self.assertIs(card["daily"], False)
        self.assertIsNone(card["checkin_line"])

    def test_the_three_check_in_states_on_the_list(self):
        self.store["concern-today"] = concern("concern-today", checkDaily=True,
            log=[{"at": "2026-12-29T08:00:00Z", "by": "person", "action": "daily", "on": True}])
        self.store["concern-old"] = concern("concern-old", checkDaily=True,
            log=[{"at": "2026-12-27T08:00:00Z", "by": "person", "action": "daily", "on": True}])
        self.store["concern-never"] = concern("concern-never", checkDaily=True, log=[])
        by_id = {c["id"]: c for c in self.client.get("/api/concerns").get_json()["concerns"]}
        self.assertEqual(by_id["concern-today"]["checkin_line"], "checked daily")
        self.assertEqual(by_id["concern-old"]["checkin_line"], "last check-in 2026-12-27")
        self.assertEqual(by_id["concern-never"]["checkin_line"], "no check-in since 2026-12-01")
        self.assertIsNone(by_id["concern-never"]["last_checkin"])

    def test_a_non_boolean_switch_is_refused_in_words_and_changes_nothing(self):
        self.store["concern-a"] = concern("concern-a", checkDaily=True)
        before = copy.deepcopy(self.store)
        resp = self.post("concern-a", {"action": "daily", "on": "yes"})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        card = resp.get_json()
        self.assertEqual(card["refusal"], "daily must be true or false")
        self.assertIs(card["daily"], True)
        self.assertEqual(self.store, before)

    def test_a_held_concern_refuses_the_switch_in_words_and_changes_nothing(self):
        self.store["concern-a"] = concern("concern-a", held=True)
        before = copy.deepcopy(self.store)
        card = self.post("concern-a", {"action": "daily", "on": True}).get_json()
        self.assertEqual(card["refusal"], "not open to change right now (a worker may have it, or it is closed)")
        self.assertIs(card["daily"], False)
        self.assertEqual(self.store, before)


if __name__ == "__main__":
    unittest.main()
