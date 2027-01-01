"""Tests for checker_queue.py: the reader of checker-queue.json."""

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

# Make the dashboard package importable from the repo root.
sys.path.insert(0, str(Path(__file__).resolve().parent))

import checker_queue  # noqa: E402
from unittest import mock


class CheckerQueueReaderTest(unittest.TestCase):
    """The reader: one call reads the file once for the whole list."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())

    def tearDown(self):
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _write(self, name, data):
        (self.tmp / name).write_text(json.dumps(data), encoding="utf-8")

    def test_matching_branch_returns_ahead(self):
        self._write("checker-queue.json", {
            "at": "2026-01-01T00:00:00Z",
            "branches": {"myrepo|agent/foo": {"ahead": 3}},
        })
        env = {"AGENT_MANAGER_PIPELINE_OPS_DIR": str(self.tmp)}
        q = checker_queue.read_checker_queue(env=env)
        self.assertEqual(q, {"myrepo|agent/foo": {"ahead": 3}})

    def test_non_matching_branch_absent(self):
        self._write("checker-queue.json", {
            "at": "2026-01-01T00:00:00Z",
            "branches": {"other|agent/bar": {"ahead": 5}},
        })
        env = {"AGENT_MANAGER_PIPELINE_OPS_DIR": str(self.tmp)}
        q = checker_queue.read_checker_queue(env=env)
        self.assertNotIn("myrepo|agent/foo", q)

    def test_missing_file_returns_empty(self):
        env = {"AGENT_MANAGER_PIPELINE_OPS_DIR": str(self.tmp / "nope")}
        q = checker_queue.read_checker_queue(env=env)
        self.assertEqual(q, {})

    def test_broken_json_returns_empty(self):
        (self.tmp / "checker-queue.json").write_text("{not json", encoding="utf-8")
        env = {"AGENT_MANAGER_PIPELINE_OPS_DIR": str(self.tmp)}
        q = checker_queue.read_checker_queue(env=env)
        self.assertEqual(q, {})

    def test_non_integer_ahead_ignored(self):
        self._write("checker-queue.json", {
            "at": "2026-01-01T00:00:00Z",
            "branches": {"myrepo|agent/foo": {"ahead": "three"}},
        })
        env = {"AGENT_MANAGER_PIPELINE_OPS_DIR": str(self.tmp)}
        q = checker_queue.read_checker_queue(env=env)
        self.assertEqual(q, {})

    def test_one_call_reads_once(self):
        """One call reads the file once for the whole list."""
        self._write("checker-queue.json", {
            "at": "2026-01-01T00:00:00Z",
            "branches": {"myrepo|agent/foo": {"ahead": 1}, "myrepo|agent/bar": {"ahead": 2}},
        })
        env = {"AGENT_MANAGER_PIPELINE_OPS_DIR": str(self.tmp)}
        # Patch Path.open to count opens.
        real_open = Path.open
        opens = {"n": 0}

        def counting_open(self, *args, **kwargs):
            opens["n"] += 1
            return real_open(self, *args, **kwargs)

        with mock.patch.object(Path, "open", counting_open):
            q = checker_queue.read_checker_queue(env=env)
        self.assertEqual(opens["n"], 1, "reader must open checker-queue.json exactly once")
        self.assertEqual(len(q), 2)


class CheckerQueueAttachTest(unittest.TestCase):
    """attach_checker_ahead: adds checkerAhead on the matching branch only."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())

    def tearDown(self):
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _write(self, name, data):
        (self.tmp / name).write_text(json.dumps(data), encoding="utf-8")

    def test_sets_key_only_on_matching_branch_and_project(self):
        self._write("checker-queue.json", {
            "at": "2026-01-01T00:00:00Z",
            "branches": {"myrepo|agent/foo": {"ahead": 3}},
        })
        env = {"AGENT_MANAGER_PIPELINE_OPS_DIR": str(self.tmp)}
        branches = [
            {"branch": "agent/foo", "project": {"repoRoot": "/some/myrepo"}},
            {"branch": "agent/bar", "project": {"repoRoot": "/some/myrepo"}},
        ]
        result = checker_queue.attach_checker_ahead(branches, env=env)
        self.assertEqual(result[0].get("checkerAhead"), 3)
        self.assertNotIn("checkerAhead", result[1])

    def test_absent_branch_keeps_no_key(self):
        self._write("checker-queue.json", {
            "at": "2026-01-01T00:00:00Z",
            "branches": {"myrepo|agent/other": {"ahead": 1}},
        })
        env = {"AGENT_MANAGER_PIPELINE_OPS_DIR": str(self.tmp)}
        branches = [{"branch": "agent/foo", "project": {"repoRoot": "/some/myrepo"}}]
        result = checker_queue.attach_checker_ahead(branches, env=env)
        self.assertNotIn("checkerAhead", result[0])

    def test_list_still_answers_when_file_missing_or_broken(self):
        env = {"AGENT_MANAGER_PIPELINE_OPS_DIR": str(self.tmp / "nope")}
        branches = [{"branch": "agent/foo", "project": {"repoRoot": "/some/myrepo"}}]
        result = checker_queue.attach_checker_ahead(branches, env=env)
        self.assertEqual(len(result), 1)
        self.assertNotIn("checkerAhead", result[0])

    def test_broken_json_returns_empty_without_raising(self):
        (self.tmp / "checker-queue.json").write_text("{bad", encoding="utf-8")
        env = {"AGENT_MANAGER_PIPELINE_OPS_DIR": str(self.tmp)}
        branches = [{"branch": "agent/foo", "project": {"repoRoot": "/some/myrepo"}}]
        result = checker_queue.attach_checker_ahead(branches, env=env)
        self.assertEqual(len(result), 1)
        self.assertNotIn("checkerAhead", result[0])


if __name__ == "__main__":
    unittest.main()
