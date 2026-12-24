"""Tests for GET /api/critical (items and suggestions pass-through) and POST /api/critical/clear (clear by named id).

The node call is replaced by a fake _run_node, so no node process, queue or model is needed.
"""
import json
import os
import sys
import types
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from flask import Flask  # noqa: E402

import critical_state  # noqa: E402


def fake_node(answer, code=0, calls=None):
    def run(*args):
        if calls is not None:
            calls.append(args)
        return types.SimpleNamespace(stdout=json.dumps(answer) + "\n", stderr="", returncode=code)
    return run


class CriticalClearTests(unittest.TestCase):
    def setUp(self):
        app = Flask(__name__)
        app.register_blueprint(critical_state.critical_state_bp)
        self.client = app.test_client()
        self.original = critical_state._run_node
        self.calls = []

    def tearDown(self):
        critical_state._run_node = self.original

    def use(self, answer, code=0):
        critical_state._run_node = fake_node(answer, code, self.calls)

    def test_clear_with_id_calls_cli_and_returns_200(self):
        self.use({"ok": True, "cleared": {"type": "task", "id": "T-1"}})
        resp = self.client.post("/api/critical/clear", json={"id": "T-1"})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(self.calls, [("clear", "T-1")])
        self.assertEqual(resp.get_json()["cleared"]["id"], "T-1")

    def test_unknown_id_passes_through_js_answer(self):
        self.use({"ok": True, "cleared": None})
        resp = self.client.post("/api/critical/clear", json={"id": "T-9"})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(self.calls, [("clear", "T-9")])
        self.assertIsNone(resp.get_json()["cleared"])

    def test_all_true_body_runs_clear_with_all_flag(self):
        self.use({"ok": True, "cleared": {"type": "task", "id": "T-1"}, "remaining": []})
        resp = self.client.post("/api/critical/clear", json={"all": True})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(self.calls, [("clear", "--all")])

    def test_clear_without_body_is_400_and_never_calls_cli(self):
        self.use({"ok": True, "cleared": None})
        resp = self.client.post("/api/critical/clear")
        self.assertEqual(resp.status_code, 400)
        self.assertIn("error", resp.get_json())
        self.assertEqual(self.calls, [])

    def test_clear_without_id_is_400_and_never_calls_cli(self):
        self.use({"ok": True, "cleared": None})
        resp = self.client.post("/api/critical/clear", json={"by": "x"})
        self.assertEqual(resp.status_code, 400)
        self.assertIn("error", resp.get_json())
        self.assertEqual(self.calls, [])

    def test_clear_with_flag_like_id_is_400_and_never_calls_cli(self):
        self.use({"ok": True, "cleared": None})
        resp = self.client.post("/api/critical/clear", json={"id": "--all"})
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(self.calls, [])

    def test_get_passes_items_and_suggestions_from_status(self):
        item = {"type": "task", "id": "T-1", "setAt": "2026-12-22T00:00:00Z", "setBy": "operator-ui"}
        sugg = {"type": "feature", "id": "F-2", "setAt": "2026-12-22T00:00:00Z", "setBy": "someone"}
        self.use({"ok": True, "critical": item, "items": [item], "suggestions": [sugg]})
        resp = self.client.get("/api/critical")
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertEqual(body["items"], [item])
        self.assertEqual(body["suggestions"], [sugg])
        self.assertEqual(body["critical"], item)

    def test_get_defaults_items_and_suggestions_to_empty_lists(self):
        self.use({"ok": True, "critical": None})
        body = self.client.get("/api/critical").get_json()
        self.assertEqual(body["items"], [])
        self.assertEqual(body["suggestions"], [])


if __name__ == "__main__":
    unittest.main()
