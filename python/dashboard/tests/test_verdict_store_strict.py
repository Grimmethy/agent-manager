"""A verdict store that is not a JSON object, or cannot be read, must make every writer raise and must leave the file untouched.

Regression for the data-loss path where the lenient reader returned {} and the next write replaced the whole store.
All queue dirs are temporary; the verdict_recorded journal is patched out so nothing is written outside the temp folder.
"""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import branch_verdicts as bv  # noqa: E402
from verdict_store import STORE_NAME  # noqa: E402

SHA = "b" * 40


class VerdictStoreStrictWriteTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.qdir = Path(self.tmp.name) / "queue"
        self.qdir.mkdir()
        self.assertTrue(str(self.qdir).startswith(self.tmp.name))
        self.store = self.qdir / STORE_NAME
        self.emits = []
        patcher = mock.patch.object(bv, "_emit_verdict_event", side_effect=lambda *a: self.emits.append(a))
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_non_object_json_store_is_refused_and_untouched(self):
        raw = b"[1, 2, 3]"
        self.store.write_bytes(raw)
        with self.assertRaises(bv.VerdictStoreCorruptError):
            bv.record_verdict(str(self.qdir), "agent/x", SHA, "needs-work", ["r"], "manual")
        self.assertEqual(self.store.read_bytes(), raw)
        self.assertEqual(self.emits, [])

    def test_transient_read_error_is_refused_and_does_not_overwrite(self):
        bv.record_verdict(str(self.qdir), "agent/keep", SHA, "merge", ["ok"], "manual")
        before = self.store.read_bytes()
        self.emits.clear()
        real_read_text = Path.read_text

        def flaky_read_text(path_self, *args, **kwargs):
            if path_self == self.store:
                raise OSError("simulated transient read error")
            return real_read_text(path_self, *args, **kwargs)

        with mock.patch.object(Path, "read_text", flaky_read_text):
            with self.assertRaises(bv.VerdictStoreCorruptError):
                bv.record_verdict(str(self.qdir), "agent/new", SHA, "needs-work", ["r"], "manual")
        self.assertEqual(self.store.read_bytes(), before)
        stored = bv.load_verdicts(str(self.qdir))
        self.assertIn("agent/keep", stored)
        self.assertNotIn("agent/new", stored)
        self.assertEqual(self.emits, [])


if __name__ == "__main__":
    unittest.main()
