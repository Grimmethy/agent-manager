import json
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

try:
    import flask  # noqa: F401
except ImportError:
    # The helper module imports flask at load time; the pace helpers never touch it.
    _stub = types.ModuleType("flask")
    _stub.abort = lambda *a, **k: None
    _stub.request = None
    sys.modules["flask"] = _stub

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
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


if __name__ == "__main__":
    unittest.main()
