"""Tests for python/dashboard/archive_replacement.py.

Every test uses a temp folder so it cannot reach the live queue. The module
under test is loaded via an in-process ``sys.path`` insert.
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest

# Make the dashboard package importable without installing it.
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import archive_replacement as ar  # noqa: E402


class DependsOnTests(unittest.TestCase):
    """Cover repoint_depends_on."""

    def _make_record(self, deps: list[str]) -> dict:
        return {"id": "adhoc-task-1234567890123", "dependsOn": list(deps)}

    def test_open_dependent_naming_old_id_names_new_id(self):
        """An open dependent that names the archived id names the new id."""
        record = self._make_record(["adhoc-old-1111111111111", "adhoc-other-2222222222222"])
        new_record, changed = ar.repoint_depends_on(record, "adhoc-old-1111111111111", "adhoc-new-3333333333333")
        self.assertTrue(changed)
        self.assertEqual(new_record["dependsOn"], ["adhoc-new-3333333333333", "adhoc-other-2222222222222"])

    def test_dependent_naming_both_old_and_new_ends_with_one_entry(self):
        """A dependent naming both old and replacement ends with one entry."""
        record = self._make_record(["adhoc-old-1111111111111", "adhoc-new-3333333333333", "adhoc-other-2222222222222"])
        new_record, changed = ar.repoint_depends_on(record, "adhoc-old-1111111111111", "adhoc-new-3333333333333")
        self.assertTrue(changed)
        self.assertEqual(new_record["dependsOn"], ["adhoc-new-3333333333333", "adhoc-other-2222222222222"])

    def test_unrelated_dependent_is_unchanged(self):
        """An unrelated dependent is byte-identical after the call."""
        record = self._make_record(["adhoc-other-2222222222222", "adhoc-other-4444444444444"])
        new_record, changed = ar.repoint_depends_on(record, "adhoc-old-1111111111111", "adhoc-new-3333333333333")
        self.assertFalse(changed)
        self.assertEqual(new_record, record)

    def test_second_call_with_same_arguments_changes_nothing(self):
        """A second call with the same arguments changes nothing."""
        record = self._make_record(["adhoc-old-1111111111111"])
        first, _ = ar.repoint_depends_on(record, "adhoc-old-1111111111111", "adhoc-new-3333333333333")
        second, changed = ar.repoint_depends_on(first, "adhoc-old-1111111111111", "adhoc-new-3333333333333")
        self.assertFalse(changed)
        self.assertEqual(second, first)

    def test_old_id_absent_is_noop(self):
        """No replacement: dependents are untouched and the slot is freed."""
        record = self._make_record(["adhoc-other-2222222222222"])
        new_record, changed = ar.repoint_depends_on(record, "adhoc-old-1111111111111", "adhoc-new-3333333333333")
        self.assertFalse(changed)
        self.assertEqual(new_record, record)


class CriticalSlotTests(unittest.TestCase):
    """Cover move_critical_slot."""

    def test_moved_entry_keeps_setby(self):
        """A critical entry moved to the replacement keeps its setBy."""
        entries = [{"id": "adhoc-old-1111111111111", "setBy": "operator-ui", "setAt": "2027-01-01T00:00:00Z"}]
        new_entries, changed = ar.move_critical_slot(entries, "adhoc-old-1111111111111", "adhoc-new-3333333333333")
        self.assertTrue(changed)
        self.assertEqual(new_entries[0]["id"], "adhoc-new-3333333333333")
        self.assertEqual(new_entries[0]["setBy"], "operator-ui")
        self.assertEqual(new_entries[0]["setAt"], "2027-01-01T00:00:00Z")

    def test_replacement_already_on_list_is_not_added_twice(self):
        """A replacement already on the list is not added twice."""
        entries = [
            {"id": "adhoc-old-1111111111111", "setBy": "operator-ui", "setAt": "2027-01-01T00:00:00Z"},
            {"id": "adhoc-new-3333333333333", "setBy": "hub-worker", "setAt": "2027-01-02T00:00:00Z"},
        ]
        new_entries, changed = ar.move_critical_slot(entries, "adhoc-old-1111111111111", "adhoc-new-3333333333333")
        self.assertTrue(changed)
        ids = [e["id"] for e in new_entries]
        self.assertEqual(ids, ["adhoc-new-3333333333333"])
        # The surviving entry keeps its own setBy.
        self.assertEqual(new_entries[0]["setBy"], "hub-worker")

    def test_old_id_absent_is_noop(self):
        """An unknown old id is a no-op."""
        entries = [{"id": "adhoc-other-2222222222222", "setBy": "operator-ui", "setAt": "2027-01-01T00:00:00Z"}]
        new_entries, changed = ar.move_critical_slot(entries, "adhoc-old-1111111111111", "adhoc-new-3333333333333")
        self.assertFalse(changed)
        self.assertEqual(new_entries, entries)


class FindReplacementProblemTests(unittest.TestCase):
    """Cover find_replacement_problem."""

    def test_unknown_replacement_gives_error(self):
        """An unknown replacement gives an error from find_replacement_problem."""
        task_ids = {"adhoc-live-1111111111111", "adhoc-live-2222222222222"}
        err = ar.find_replacement_problem(task_ids, "adhoc-missing-9999999999999")
        self.assertIsInstance(err, str)
        self.assertIn("adhoc-missing-9999999999999", err)

    def test_known_replacement_returns_none(self):
        """A live replacement id returns None."""
        task_ids = {"adhoc-live-1111111111111"}
        self.assertIsNone(ar.find_replacement_problem(task_ids, "adhoc-live-1111111111111"))


class WriteJsonAtomicTests(unittest.TestCase):
    """Cover write_json_atomic."""

    def test_writes_and_renames(self):
        """write_json_atomic writes a temp file then renames."""
        with tempfile.TemporaryDirectory() as tmp:
            target = os.path.join(tmp, "data.json")
            data = {"ok": True, "items": [1, 2, 3]}
            ar.write_json_atomic(target, data)
            self.assertTrue(os.path.exists(target))
            with open(target, "r", encoding="utf-8") as f:
                written = json.load(f)
            self.assertEqual(written, data)

    def test_no_temp_file_left_on_failure(self):
        """On write failure the temp file is removed and the exception is re-raised."""
        with tempfile.TemporaryDirectory() as tmp:
            target = os.path.join(tmp, "data.json")
            # Point the temp file into a non-existent subfolder so the rename fails.
            class BadMkstemp:
                def __init__(self, real):
                    self._real = real
                def __call__(self, **kwargs):
                    fd, path = self._real(**kwargs)
                    # Move the fd into a non-writable path by unlinking immediately.
                    os.close(fd)
                    os.unlink(path)
                    return -1, path  # fd=-1 will fail on os.fdopen
            original = tempfile.mkstemp
            try:
                tempfile.mkstemp = BadMkstemp(original)
                with self.assertRaises((OSError, ValueError)):
                    ar.write_json_atomic(target, {"x": 1})
                # No stray temp file left behind.
                self.assertEqual(os.listdir(tmp), [])
            finally:
                tempfile.mkstemp = original


class ReplaceCriticalEntryTests(unittest.TestCase):
    """Cover replace_critical_entry (step 2 of 3).

    Tests use mocked status/clear/set calls so they cannot reach the live queue.
    """

    def _make_entry(self, id: str, set_by: str = "operator-ui", set_at: str = "2027-01-01T00:00:00Z") -> dict:
        return {"type": "task", "id": id, "setBy": set_by, "setAt": set_at}

    def test_moved_entry_keeps_setby_and_writes_through_writer(self):
        """A critical entry moved to the replacement keeps its setBy and the list is rewritten."""
        from routes import critical_state as cs
        import unittest.mock as mock

        old_entries = [self._make_entry("old-1111111111111")]
        status_call_count = [0]

        def fake_status(run=None):
            status_call_count[0] += 1
            return {"ok": True, "critical": old_entries[0], "items": old_entries, "suggestions": []}, 200

        written_calls = []

        def fake_clear(ident=None, run=None, by=None):
            written_calls.append(("clear", ident))
            return {"ok": True, "cleared": None}, 200

        def fake_answer(run, *args):
            written_calls.append(("answer", args))
            # Simulate successful add for each set-task/set-feature call.
            return {"ok": True, "state": {"id": args[1]}}, 0

        with mock.patch.object(cs, "status", fake_status), \
             mock.patch.object(cs, "clear", fake_clear), \
             mock.patch.object(cs, "_answer", fake_answer):
            result = cs.replace_critical_entry("old-1111111111111", "new-3333333333333")

        self.assertTrue(result)
        self.assertEqual(status_call_count[0], 1)
        self.assertEqual(written_calls[0], ("clear", None))
        self.assertEqual(written_calls[1], ("answer", ("set-task", "new-3333333333333", "--by", "operator-ui")))

    def test_replacement_already_on_list_is_not_added_twice(self):
        """A replacement already on the list is not added twice."""
        from routes import critical_state as cs
        import unittest.mock as mock

        old_entries = [
            self._make_entry("old-1111111111111"),
            self._make_entry("new-3333333333333"),
        ]
        written_calls = []

        def fake_status(run=None):
            return {"ok": True, "critical": old_entries[0], "items": old_entries, "suggestions": []}, 200

        def fake_clear(ident=None, run=None, by=None):
            written_calls.append(("clear", ident))
            return {"ok": True, "cleared": None}, 200

        def fake_answer(run, *args):
            written_calls.append(("answer", args))
            return {"ok": True, "state": {"id": args[1]}}, 0

        with mock.patch.object(cs, "status", fake_status), \
             mock.patch.object(cs, "clear", fake_clear), \
             mock.patch.object(cs, "_answer", fake_answer):
            result = cs.replace_critical_entry("old-1111111111111", "new-3333333333333")

        self.assertTrue(result)
        # The old entry is removed, the new one keeps its own setBy ("operator-ui" from the second entry).
        # Only one add call: for new-3333333333333.
        add_calls = [c for c in written_calls if c[0] == "answer"]
        self.assertEqual(len(add_calls), 1)
        self.assertEqual(add_calls[0][1], ("set-task", "new-3333333333333", "--by", "operator-ui"))

    def test_second_call_with_same_arguments_changes_nothing(self):
        """A second call with the same arguments changes nothing."""
        from routes import critical_state as cs
        import unittest.mock as mock

        # After the first call, the list has new-3333333333333 (the replacement).
        entries_after_first = [self._make_entry("new-3333333333333")]
        written_calls = []

        def fake_status(run=None):
            return {"ok": True, "critical": entries_after_first[0], "items": entries_after_first, "suggestions": []}, 200

        def fake_clear(ident=None, run=None, by=None):
            written_calls.append(("clear", ident))
            return {"ok": True, "cleared": None}, 200

        def fake_answer(run, *args):
            written_calls.append(("answer", args))
            return {"ok": True, "state": {"id": args[1]}}, 0

        with mock.patch.object(cs, "status", fake_status), \
             mock.patch.object(cs, "clear", fake_clear), \
             mock.patch.object(cs, "_answer", fake_answer):
            result = cs.replace_critical_entry("old-1111111111111", "new-3333333333333")

        self.assertTrue(result)
        # old_id is not on the list, so move_critical_slot returns False and no write happens.
        self.assertEqual(written_calls, [])

    def test_write_failure_raises(self):
        """A write failure raises so the caller can refuse the archive."""
        from routes import critical_state as cs
        import unittest.mock as mock

        old_entries = [self._make_entry("old-1111111111111")]

        def fake_status(run=None):
            return {"ok": True, "critical": old_entries[0], "items": old_entries, "suggestions": []}, 200

        def fake_clear(ident=None, run=None, by=None):
            return {"ok": False, "error": "clear failed"}, 500

        with mock.patch.object(cs, "status", fake_status), \
             mock.patch.object(cs, "clear", fake_clear):
            with self.assertRaises(RuntimeError) as ctx:
                cs.replace_critical_entry("old-1111111111111", "new-3333333333333")
            self.assertIn("clear failed", str(ctx.exception))


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
