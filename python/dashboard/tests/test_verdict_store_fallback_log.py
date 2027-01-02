"""load_verdicts logs a warning naming the store path when it falls back to {} on OSError or ValueError."""
import sys
import tempfile
import unittest
from pathlib import Path

# Make python/dashboard importable regardless of the current working directory.
_DASHBOARD_DIR = str(Path(__file__).resolve().parents[1])
if _DASHBOARD_DIR not in sys.path:
    sys.path.insert(0, _DASHBOARD_DIR)

from verdict_store import _store_path, load_verdicts  # noqa: E402


class LoadVerdictsFallbackLogTest(unittest.TestCase):
    def test_oserror_logs_warning_with_store_path_and_returns_empty(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = _store_path(tmp)
            # A directory at the store path makes the read raise IsADirectoryError (an OSError).
            store.mkdir(parents=True)
            with self.assertLogs(level="WARNING") as cm:
                result = load_verdicts(tmp)
            self.assertEqual(result, {})
            self.assertTrue(any(str(store) in line for line in cm.output), cm.output)

    def test_valueerror_logs_warning_with_store_path_and_returns_empty(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = _store_path(tmp)
            store.write_text("{not json", encoding="utf-8")
            with self.assertLogs(level="WARNING") as cm:
                result = load_verdicts(tmp)
            self.assertEqual(result, {})
            self.assertTrue(any(str(store) in line for line in cm.output), cm.output)

    def test_valid_store_returns_dict_and_logs_nothing(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = _store_path(tmp)
            store.write_text('{"a": {}}', encoding="utf-8")
            with self.assertNoLogs(level="WARNING"):
                result = load_verdicts(tmp)
            self.assertEqual(result, {"a": {}})


if __name__ == "__main__":
    unittest.main()
