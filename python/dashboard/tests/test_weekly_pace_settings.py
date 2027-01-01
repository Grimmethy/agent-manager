import importlib.util
import json
import os
import sys
import tempfile
import time
import types
import unittest
from pathlib import Path
from unittest import mock

HAVE_FLASK = importlib.util.find_spec("flask") is not None

try:
    import flask  # noqa: F401
except ImportError:
    # The helper module imports flask at load time; the pace helpers never touch it.
    _stub = types.ModuleType("flask")
    _stub.abort = lambda *a, **k: None
    _stub.request = None
    sys.modules["flask"] = _stub

DASHBOARD_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(DASHBOARD_DIR))
import app_settings_helpers as h  # noqa: E402


class WeeklyPaceSettingsTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "dashboard-settings.json"
        patcher = mock.patch.object(h, "DASHBOARD_SETTINGS_PATH", self.path)
        patcher.start()
        self.addCleanup(patcher.stop)

    def _write(self, data):
        self.path.write_text(json.dumps(data), encoding="utf-8")

    def _load(self):
        return json.loads(self.path.read_text(encoding="utf-8"))

    def test_empty_removes_field_and_keeps_others(self):
        self._write({"chatRoundsAheadHours": 5, "chatRoundsFreePercent": 20, "claudeDefaultModel": "opus"})
        h.save_weekly_pace_settings("", "30")
        data = self._load()
        self.assertNotIn("chatRoundsAheadHours", data)
        self.assertEqual(data["chatRoundsFreePercent"], 30.0)
        self.assertEqual(data["claudeDefaultModel"], "opus")

    def test_invalid_input_refused_and_bytes_unchanged(self):
        self._write({"claudeDefaultModel": "opus"})
        before = self.path.read_bytes()
        for hours, percent in [("-1", ""), ("", "101"), ("abc", "")]:
            with self.subTest(hours=hours, percent=percent):
                with self.assertRaises(ValueError):
                    h.save_weekly_pace_settings(hours, percent)
                self.assertEqual(self.path.read_bytes(), before)

    def test_corrupt_file_is_not_overwritten(self):
        self.path.write_text("{not json", encoding="utf-8")
        with self.assertRaises(ValueError):
            h.save_weekly_pace_settings("3", "")
        self.assertEqual(self.path.read_text(encoding="utf-8"), "{not json")

    def test_strict_read_cases(self):
        with self.assertRaises(FileNotFoundError):
            h.read_dashboard_settings_strict()
        self.path.write_text("{not json", encoding="utf-8")
        with self.assertRaises(ValueError):
            h.read_dashboard_settings_strict()
        self._write([1, 2])
        with self.assertRaises(ValueError):
            h.read_dashboard_settings_strict()
        self._write({"a": 1})
        self.assertEqual(h.read_dashboard_settings_strict(), {"a": 1})

    def test_validate_reasons_and_no_file_created(self):
        self.assertIsNone(h.validate_weekly_pace("", ""))
        self.assertIsNone(h.validate_weekly_pace("2.5", "100"))
        self.assertIsNotNone(h.validate_weekly_pace("-1", ""))
        self.assertIsNotNone(h.validate_weekly_pace("", "101"))
        self.assertIsNotNone(h.validate_weekly_pace("abc", ""))
        self.assertIsNotNone(h.validate_weekly_pace("nan", ""))
        self.assertFalse(self.path.exists())

    def test_write_uses_sibling_temp_and_os_replace(self):
        self._write({})
        real_replace = os.replace
        with mock.patch.object(h.os, "replace", wraps=real_replace) as spy:
            h.save_weekly_pace_settings("4", "50")
        self.assertEqual(spy.call_count, 1)
        src, dst = spy.call_args[0]
        self.assertEqual(Path(src).parent, self.path.parent)
        self.assertTrue(str(src).endswith(".tmp"))
        self.assertEqual(Path(dst), self.path)


@unittest.skipUnless(HAVE_FLASK, "flask is not installed")
class WeeklyPaceRouteTests(unittest.TestCase):
    URL = "/api/settings/claude-weekly-pace"

    @classmethod
    def setUpClass(cls):
        from flask import Flask
        spec = importlib.util.spec_from_file_location(
            "claude_settings_route", DASHBOARD_DIR / "routes" / "claude_settings.py")
        route = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(route)
        cls.route = route
        cls.flask_app = Flask(__name__)
        cls.flask_app.register_blueprint(route.claude_settings_bp)

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "dashboard-settings.json"
        for patcher in [
            mock.patch.object(h, "DASHBOARD_SETTINGS_PATH", self.path),
            mock.patch.dict(sys.modules, {"app": self._fake_app()}),
            mock.patch.object(self.route, "_newest_weekly_reading", return_value=None),
        ]:
            patcher.start()
            self.addCleanup(patcher.stop)
        self.client = self.flask_app.test_client()

    def _fake_app(self):
        fake = types.ModuleType("app")
        fake.CLAUDE_EFFORT_CHOICES = h.CLAUDE_EFFORT_CHOICES
        fake.CLAUDE_MODEL_CHOICES = h.CLAUDE_MODEL_CHOICES
        fake.claude_defaults = h.claude_defaults
        fake.write_dashboard_settings = h.write_dashboard_settings
        fake.is_claude_token_configured = lambda: False
        return fake

    def _write(self, data):
        self.path.write_text(json.dumps(data), encoding="utf-8")

    def _load(self):
        return json.loads(self.path.read_text(encoding="utf-8"))

    def _post(self, hours, percent):
        return self.client.post(self.URL, json={"chatRoundsAheadHours": hours, "chatRoundsFreePercent": percent})

    def test_both_values_saved_and_other_keys_kept(self):
        self._write({"claudeDefaultModel": "opus"})
        resp = self._post("3", "40")
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertTrue(body["saved"])
        self.assertEqual(body["weeklyPaceMessages"], {"chatRoundsAheadHours": "saved", "chatRoundsFreePercent": "saved"})
        data = self._load()
        self.assertEqual(data["chatRoundsAheadHours"], 3.0)
        self.assertEqual(data["chatRoundsFreePercent"], 40.0)
        self.assertEqual(data["claudeDefaultModel"], "opus")

    def test_empty_field_removes_its_name(self):
        self._write({"chatRoundsAheadHours": 5, "chatRoundsFreePercent": 20, "claudeDefaultModel": "opus"})
        resp = self._post("", "30")
        self.assertEqual(resp.status_code, 200)
        data = self._load()
        self.assertNotIn("chatRoundsAheadHours", data)
        self.assertEqual(data["chatRoundsFreePercent"], 30.0)
        self.assertEqual(data["claudeDefaultModel"], "opus")

    def test_out_of_range_and_non_number_refused_bytes_unchanged(self):
        self._write({"claudeDefaultModel": "opus"})
        before = self.path.read_bytes()
        cases = [
            ("-1", "", "chatRoundsAheadHours"),
            ("", "101", "chatRoundsFreePercent"),
            ("abc", "", "chatRoundsAheadHours"),
        ]
        for hours, percent, field in cases:
            with self.subTest(hours=hours, percent=percent):
                resp = self._post(hours, percent)
                self.assertEqual(resp.status_code, 400)
                body = resp.get_json()
                self.assertFalse(body["saved"])
                self.assertIn(field, body["weeklyPaceMessages"])
                self.assertEqual(self.path.read_bytes(), before)

    def test_non_object_body_refused(self):
        resp = self.client.post(self.URL, data="[]", content_type="application/json")
        self.assertEqual(resp.status_code, 400)

    def test_unwritable_file_gives_per_field_message_and_is_not_replaced(self):
        self._write({"claudeDefaultModel": "opus"})
        before = self.path.read_bytes()
        with mock.patch.object(h.os, "replace", side_effect=OSError(28, "No space left on device")):
            resp = self._post("3", "40")
        self.assertEqual(resp.status_code, 500)
        body = resp.get_json()
        self.assertFalse(body["saved"])
        self.assertIn("not saved", body["weeklyPaceMessages"]["chatRoundsAheadHours"])
        self.assertIn("not saved", body["weeklyPaceMessages"]["chatRoundsFreePercent"])
        self.assertEqual(self.path.read_bytes(), before)
        self.assertFalse(self.path.with_name(self.path.name + ".tmp").exists())

    def test_corrupt_file_gives_per_field_message_and_is_not_replaced(self):
        self.path.write_text("{not json", encoding="utf-8")
        resp = self._post("3", "40")
        self.assertEqual(resp.status_code, 500)
        body = resp.get_json()
        self.assertIn("corrupt", body["weeklyPaceMessages"]["chatRoundsAheadHours"])
        self.assertIn("corrupt", body["weeklyPaceMessages"]["chatRoundsFreePercent"])
        self.assertEqual(self.path.read_text(encoding="utf-8"), "{not json")

    def test_get_after_reload_shows_saved_values(self):
        self._post("2.5", "60")
        resp = self.client.get("/api/settings/claude")
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertEqual(body["chatRoundsAheadHours"], 2.5)
        self.assertEqual(body["chatRoundsFreePercent"], 60.0)
        self.assertEqual(body["model"], "sonnet")

    def test_get_with_no_file_has_no_pace_values(self):
        body = self.client.get("/api/settings/claude").get_json()
        self.assertIsNone(body["chatRoundsAheadHours"])
        self.assertIsNone(body["chatRoundsFreePercent"])

    def test_usage_line_no_current_reading_when_none_exists(self):
        body = self.client.get("/api/settings/claude").get_json()
        self.assertEqual(body["weeklyUsageLine"], "no current reading")

    def test_usage_line_age_computed_at_request_time(self):
        with mock.patch.object(self.route, "_newest_weekly_reading",
                               return_value={"takenAt": time.time() - 180}):
            body = self.client.get("/api/settings/claude").get_json()
        self.assertEqual(body["weeklyUsageLine"], "weekly usage reading 3 min old")


if __name__ == "__main__":
    unittest.main()
