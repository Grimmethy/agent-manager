"""record_verdict and clear_verdict must refuse to write when the verdict store is unreadable or corrupt.

The store is a temporary file. Each case must raise and leave the file's bytes exactly as they were,
so a corrupt store is never overwritten with a fresh single-record store.
"""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import branch_verdicts as bv  # noqa: E402
from verdict_store import STORE_NAME, VerdictStoreCorruptError  # noqa: E402

SHA = "a" * 40
BRANCH = "agent/example"
_REAL_READ_TEXT = Path.read_text


class WriteGuardTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.qdir = Path(self.tmp.name) / "queue"
        self.qdir.mkdir()
        self.store = self.qdir / STORE_NAME
        patcher = mock.patch.object(bv, "_emit_verdict_event")
        self.emit = patcher.start()
        self.addCleanup(patcher.stop)

    def _write_valid_store(self):
        self.store.write_text('{"agent/example": {"' + SHA + '": {"verdict": "merge", "reasons": ["ok"], '
                              '"source": "chat", "verifiedAt": "2026-01-01T00:00:00Z", "owner_decision": false}}}',
                              encoding="utf-8")
        return self.store.read_bytes()

    def _assert_refused_and_unchanged(self, before, call):
        with self.assertRaises(VerdictStoreCorruptError):
            call()
        self.assertEqual(self.store.read_bytes(), before)
        self.emit.assert_not_called()

    def test_unreadable_store_refuses_record_and_clear(self):
        before = self._write_valid_store()
        store = self.store

        def fake_read_text(path_self, *args, **kwargs):
            if path_self == store:
                raise OSError("simulated unreadable store")
            return _REAL_READ_TEXT(path_self, *args, **kwargs)

        with mock.patch.object(Path, "read_text", autospec=True, side_effect=fake_read_text):
            self._assert_refused_and_unchanged(
                before, lambda: bv.record_verdict(self.qdir, BRANCH, SHA, "needs-work", ["x"], "chat"))
            self._assert_refused_and_unchanged(
                before, lambda: bv.clear_verdict(self.qdir, BRANCH, SHA))

    def test_invalid_json_store_refuses_record_and_clear(self):
        self.store.write_bytes(b"{not json")
        before = self.store.read_bytes()
        self._assert_refused_and_unchanged(
            before, lambda: bv.record_verdict(self.qdir, BRANCH, SHA, "needs-work", ["x"], "chat"))
        self._assert_refused_and_unchanged(
            before, lambda: bv.clear_verdict(self.qdir, BRANCH, SHA))

    def test_non_object_json_store_refuses_record_and_clear(self):
        self.store.write_bytes(b"[1, 2, 3]")
        before = self.store.read_bytes()
        self._assert_refused_and_unchanged(
            before, lambda: bv.record_verdict(self.qdir, BRANCH, SHA, "needs-work", ["x"], "chat"))
        self._assert_refused_and_unchanged(
            before, lambda: bv.clear_verdict(self.qdir, BRANCH, SHA))


if __name__ == "__main__":
    unittest.main()
