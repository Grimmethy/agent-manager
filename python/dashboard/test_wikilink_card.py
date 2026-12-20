"""Tests for routes/wikilink_card.py: the script is stood in for, the routes are the real ones on a small app."""
import json
import subprocess
import unittest
from pathlib import Path
from unittest import mock

from flask import Flask

from routes import wikilink_card


class WikilinkCardRoutes(unittest.TestCase):
    def setUp(self):
        app = Flask(__name__, template_folder=str(Path(wikilink_card.__file__).resolve().parents[1] / "templates"))
        app.register_blueprint(wikilink_card.wikilink_card_bp)
        self.client = app.test_client()
        self.calls = []

    def _answering(self, stdout):
        def run(cmd, **kw):
            self.calls.append((cmd[-1], kw.get("input")))
            return subprocess.CompletedProcess(cmd, 0, stdout=stdout, stderr="")
        return mock.patch.object(wikilink_card.subprocess, "run", run)

    def test_the_page_is_one_column_for_a_phone(self):
        page = self.client.get("/wikilink-card").get_data(as_text=True)
        self.assertIn('content="width=device-width, initial-scale=1"', page)
        for label in ("Approve", "Change", "Callers still on the old link code", "Unchecked since"):
            self.assertIn(label, page)

    def test_the_card_is_the_scripts_answer(self):
        with self._answering('{"ok":true,"folders":[],"callers":[],"batch":null}\n'):
            got = self.client.get("/api/wikilink-card")
        self.assertEqual((got.status_code, got.get_json()["folders"]), (200, []))
        self.assertEqual(self.calls, [("card", None)])

    def test_a_failure_is_said(self):
        with self._answering('{"ok":false,"detail":"WIKILINK_BIN is not set"}'):
            got = self.client.get("/api/wikilink-card")
        self.assertEqual((got.status_code, got.get_json()["detail"]), (500, "WIKILINK_BIN is not set"))
        with self._answering(""):
            got = self.client.get("/api/wikilink-card")
        self.assertIn("did not answer", got.get_json()["detail"])

    def test_approve_and_change_are_passed_on_and_a_refusal_is_409(self):
        with self._answering('{"ok":true}'):
            got = self.client.post("/api/wikilink-card/batch", json={"id": "b1", "action": "change", "note": "n"})
        self.assertEqual(got.status_code, 200)
        self.assertEqual(self.calls[0][0], "answer")
        self.assertEqual(json.loads(self.calls[0][1]), {"id": "b1", "action": "change", "note": "n"})
        with self._answering('{"ok":false,"detail":"no batch b1"}'):
            got = self.client.post("/api/wikilink-card/batch", json={"id": "b1", "action": "approve"})
        self.assertEqual((got.status_code, got.get_json()["detail"]), (409, "no batch b1"))

    def test_a_bad_body_never_reaches_the_script(self):
        with self._answering('{"ok":true}'):
            for body in ({"id": "b1", "action": "apply"}, {"action": "approve"}, ["b1"]):
                self.assertEqual(self.client.post("/api/wikilink-card/batch", json=body).status_code, 400)
            self.assertEqual(self.client.post("/api/wikilink-card/batch", data="id=b1").status_code, 400)
        self.assertEqual(self.calls, [])

    def test_the_dashboard_registers_the_routes(self):
        source = (Path(wikilink_card.__file__).resolve().parents[1] / "app.py").read_text()
        self.assertIn("app.register_blueprint(wikilink_card_bp)", source)


if __name__ == "__main__":
    unittest.main()
