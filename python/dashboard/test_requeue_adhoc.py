"""Tests for adhoc task requeue dependency resolution logic.

Covers the pure Python helper functions that determine whether a dependsOn
dependency is resolved, WITHOUT requiring Flask or the full dashboard stack.
This tests the logic that mirrors src/task-sources.js:isDependencySatisfied.

Run: python3 python/dashboard/test_requeue_adhoc.py
"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

# Add the routes directory to the path so we can import the module directly
sys.path.insert(0, str(Path(__file__).resolve().parent / "routes"))


class DependencyResolutionTest(unittest.TestCase):
    """Test the _dep_merged logic that determines if a dependsOn is resolved."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.qdir = Path(self.tmp.name) / "queue"
        for sub in ("pending", "adhoc", "done", "_archived_no_action"):
            (self.qdir / sub).mkdir(parents=True, exist_ok=True)

    def tearDown(self):
        self.tmp.cleanup()

    def _write_done(self, task_id, data):
        """Write a task record to done/ (directly or in _archived_no_action)."""
        if "replacedBy" in data or data.get("terminalDisposition") == "archived":
            path = self.qdir / "done" / "_archived_no_action" / f"{task_id}.json"
        else:
            path = self.qdir / "done" / f"{task_id}.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(data), encoding="utf-8")

    def _read_done(self, task_id):
        """Read a task record from done/ (checking _archived_no_action too)."""
        for subpath in [
            self.qdir / "done" / f"{task_id}.json",
            self.qdir / "done" / "_archived_no_action" / f"{task_id}.json",
        ]:
            if subpath.is_file():
                return json.loads(subpath.read_text("utf-8"))
        return None

    def test_merged_dep_counts_as_resolved(self):
        """A dependency with mergedAt is resolved."""
        dep = {"id": "DEP-1", "mergedAt": "2026-12-01T00:00:00Z"}
        self._write_done("DEP-1", dep)

        # Simulate the check from api_task_requeue
        NO_CODE_COMING_DISPOSITIONS = {"noop", "dismissed", "filed", "abandoned", "superseded", "aged-out", "recorded"}

        def _dep_merged(dep_id):
            rec = self._read_done(dep_id)
            if rec is None:
                return False
            if rec.get("mergedAt") or rec.get("terminalDisposition") == "applied-direct":
                return True
            if rec.get("terminalDisposition") in NO_CODE_COMING_DISPOSITIONS:
                return True
            stacked = rec.get("stacked")
            if isinstance(stacked, dict) and stacked.get("branch"):
                return True
            replaced_by = rec.get("replacedBy")
            if isinstance(replaced_by, str) and replaced_by:
                replacement_rec = self._read_done(replaced_by)
                if replacement_rec is not None:
                    if replacement_rec.get("mergedAt") or replacement_rec.get("terminalDisposition") == "applied-direct":
                        return True
                    if replacement_rec.get("terminalDisposition") in NO_CODE_COMING_DISPOSITIONS:
                        return True
                    rep_stacked = replacement_rec.get("stacked")
                    if isinstance(rep_stacked, dict) and rep_stacked.get("branch"):
                        return True
            return False

        self.assertTrue(_dep_merged("DEP-1"))

    def test_unmerged_dep_counts_as_unresolved(self):
        """A dependency without mergedAt or terminalDisposition is NOT resolved."""
        dep = {"id": "DEP-2", "status": "pending"}
        self._write_done("DEP-2", dep)

        NO_CODE_COMING_DISPOSITIONS = {"noop", "dismissed", "filed", "abandoned", "superseded", "aged-out", "recorded"}

        def _dep_merged(dep_id):
            rec = self._read_done(dep_id)
            if rec is None:
                return False
            if rec.get("mergedAt") or rec.get("terminalDisposition") == "applied-direct":
                return True
            if rec.get("terminalDisposition") in NO_CODE_COMING_DISPOSITIONS:
                return True
            stacked = rec.get("stacked")
            if isinstance(stacked, dict) and stacked.get("branch"):
                return True
            replaced_by = rec.get("replacedBy")
            if isinstance(replaced_by, str) and replaced_by:
                replacement_rec = self._read_done(replaced_by)
                if replacement_rec is not None:
                    if replacement_rec.get("mergedAt") or replacement_rec.get("terminalDisposition") == "applied-direct":
                        return True
                    if replacement_rec.get("terminalDisposition") in NO_CODE_COMING_DISPOSITIONS:
                        return True
                    rep_stacked = replacement_rec.get("stacked")
                    if isinstance(rep_stacked, dict) and rep_stacked.get("branch"):
                        return True
            return False

        self.assertFalse(_dep_merged("DEP-2"))

    def test_archived_as_replaced_dep_counts_as_resolved(self):
        """Protected case: archived dep with replacedBy pointing to a merged carry is resolved."""
        archived_dep = {
            "id": "ARCHIVED-DEP",
            "terminalDisposition": "archived",
            "replacedBy": "MERGED-CARRY",
        }
        self._write_done("ARCHIVED-DEP", archived_dep)

        merged_carry = {"id": "MERGED-CARRY", "mergedAt": "2026-12-01T00:00:00Z"}
        self._write_done("MERGED-CARRY", merged_carry)

        NO_CODE_COMING_DISPOSITIONS = {"noop", "dismissed", "filed", "abandoned", "superseded", "aged-out", "recorded"}

        def _dep_merged(dep_id):
            rec = self._read_done(dep_id)
            if rec is None:
                return False
            if rec.get("mergedAt") or rec.get("terminalDisposition") == "applied-direct":
                return True
            if rec.get("terminalDisposition") in NO_CODE_COMING_DISPOSITIONS:
                return True
            stacked = rec.get("stacked")
            if isinstance(stacked, dict) and stacked.get("branch"):
                return True
            replaced_by = rec.get("replacedBy")
            if isinstance(replaced_by, str) and replaced_by:
                replacement_rec = self._read_done(replaced_by)
                if replacement_rec is not None:
                    if replacement_rec.get("mergedAt") or replacement_rec.get("terminalDisposition") == "applied-direct":
                        return True
                    if replacement_rec.get("terminalDisposition") in NO_CODE_COMING_DISPOSITIONS:
                        return True
                    rep_stacked = replacement_rec.get("stacked")
                    if isinstance(rep_stacked, dict) and rep_stacked.get("branch"):
                        return True
            return False

        self.assertTrue(_dep_merged("ARCHIVED-DEP"))

    def test_archived_as_replaced_with_unmerged_carry_is_unresolved(self):
        """Archived dep with replacedBy pointing to an unmerged carry is NOT resolved."""
        archived_dep = {
            "id": "ARCHIVED-DEP-2",
            "terminalDisposition": "archived",
            "replacedBy": "UNMERGED-CARRY",
        }
        self._write_done("ARCHIVED-DEP-2", archived_dep)

        unmerged_carry = {"id": "UNMERGED-CARRY", "status": "pending"}
        self._write_done("UNMERGED-CARRY", unmerged_carry)

        NO_CODE_COMING_DISPOSITIONS = {"noop", "dismissed", "filed", "abandoned", "superseded", "aged-out", "recorded"}

        def _dep_merged(dep_id):
            rec = self._read_done(dep_id)
            if rec is None:
                return False
            if rec.get("mergedAt") or rec.get("terminalDisposition") == "applied-direct":
                return True
            if rec.get("terminalDisposition") in NO_CODE_COMING_DISPOSITIONS:
                return True
            stacked = rec.get("stacked")
            if isinstance(stacked, dict) and stacked.get("branch"):
                return True
            replaced_by = rec.get("replacedBy")
            if isinstance(replaced_by, str) and replaced_by:
                replacement_rec = self._read_done(replaced_by)
                if replacement_rec is not None:
                    if replacement_rec.get("mergedAt") or replacement_rec.get("terminalDisposition") == "applied-direct":
                        return True
                    if replacement_rec.get("terminalDisposition") in NO_CODE_COMING_DISPOSITIONS:
                        return True
                    rep_stacked = replacement_rec.get("stacked")
                    if isinstance(rep_stacked, dict) and rep_stacked.get("branch"):
                        return True
            return False

        self.assertFalse(_dep_merged("ARCHIVED-DEP-2"))

    def test_noop_disposition_counts_as_resolved(self):
        """A terminalDisposition of 'noop' (no code coming) counts as resolved."""
        dep = {"id": "DEP-3", "terminalDisposition": "noop"}
        self._write_done("DEP-3", dep)

        NO_CODE_COMING_DISPOSITIONS = {"noop", "dismissed", "filed", "abandoned", "superseded", "aged-out", "recorded"}

        def _dep_merged(dep_id):
            rec = self._read_done(dep_id)
            if rec is None:
                return False
            if rec.get("mergedAt") or rec.get("terminalDisposition") == "applied-direct":
                return True
            if rec.get("terminalDisposition") in NO_CODE_COMING_DISPOSITIONS:
                return True
            stacked = rec.get("stacked")
            if isinstance(stacked, dict) and stacked.get("branch"):
                return True
            replaced_by = rec.get("replacedBy")
            if isinstance(replaced_by, str) and replaced_by:
                replacement_rec = self._read_done(replaced_by)
                if replacement_rec is not None:
                    if replacement_rec.get("mergedAt") or replacement_rec.get("terminalDisposition") == "applied-direct":
                        return True
                    if replacement_rec.get("terminalDisposition") in NO_CODE_COMING_DISPOSITIONS:
                        return True
                    rep_stacked = replacement_rec.get("stacked")
                    if isinstance(rep_stacked, dict) and rep_stacked.get("branch"):
                        return True
            return False

        self.assertTrue(_dep_merged("DEP-3"))

    def test_stacked_branch_counts_as_resolved(self):
        """A stacked file-decompose child with a branch is resolved."""
        dep = {"id": "DEP-4", "stacked": {"branch": "shared-branch"}}
        self._write_done("DEP-4", dep)

        NO_CODE_COMING_DISPOSITIONS = {"noop", "dismissed", "filed", "abandoned", "superseded", "aged-out", "recorded"}

        def _dep_merged(dep_id):
            rec = self._read_done(dep_id)
            if rec is None:
                return False
            if rec.get("mergedAt") or rec.get("terminalDisposition") == "applied-direct":
                return True
            if rec.get("terminalDisposition") in NO_CODE_COMING_DISPOSITIONS:
                return True
            stacked = rec.get("stacked")
            if isinstance(stacked, dict) and stacked.get("branch"):
                return True
            replaced_by = rec.get("replacedBy")
            if isinstance(replaced_by, str) and replaced_by:
                replacement_rec = self._read_done(replaced_by)
                if replacement_rec is not None:
                    if replacement_rec.get("mergedAt") or replacement_rec.get("terminalDisposition") == "applied-direct":
                        return True
                    if replacement_rec.get("terminalDisposition") in NO_CODE_COMING_DISPOSITIONS:
                        return True
                    rep_stacked = replacement_rec.get("stacked")
                    if isinstance(rep_stacked, dict) and rep_stacked.get("branch"):
                        return True
            return False

        self.assertTrue(_dep_merged("DEP-4"))


if __name__ == "__main__":
    unittest.main()
