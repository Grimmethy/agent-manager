"""Amending a step's Files line re-points unstarted dependents' Prerequisite lines.

Runs through the Flask test client. The queue is a temporary directory patched into the amend route.
"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "dashboard"))

import app as dash_app  # noqa: E402
import routes.task as routes_task  # noqa: E402


def _write(folder, task_id, record):
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"{task_id}.json"
    path.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    return path


def _record(task_id, raw_text, **extra):
    rec = {"id": task_id, "promptContext": {"rawText": raw_text}, "history": []}
    rec.update(extra)
    return rec


class AmendDependentsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.qdir = self.tmp / "queue"
        self.qdir.mkdir()
        env = mock.patch.dict(os.environ, {"AGENT_MANAGER_NODES_DIR": str(self.tmp / "nodes")})
        env.start()
        self.addCleanup(env.stop)
        route = mock.patch.object(routes_task, "_qdir_for_request", lambda body: (self.qdir, None))
        route.start()
        self.addCleanup(route.stop)
        self.client = dash_app.app.test_client()

    def _amend_step1(self):
        _write(self.qdir / "pending", "step1", _record("step1", "Step one\nFiles: a.js"))
        return self.client.post("/api/task/pending/step1/amend", json={"reason": "file moved", "files": ["b.py"]})

    def test_amend_repoints_unstarted_dependent(self):
        step2 = _write(self.qdir / "pending", "step2", _record("step2", "Step two\nPrerequisite: a.js exports runIt"))
        resp = self._amend_step1()
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json()["dependents"]["rewritten"], ["step2"])
        rec2 = json.loads(step2.read_text(encoding="utf-8"))
        self.assertIn("Prerequisite: b.py exports runIt", rec2["promptContext"]["rawText"])
        events = [e for e in rec2["history"] if e.get("stage") == "prerequisite-repointed"]
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["amendedTaskId"], "step1")
        self.assertEqual(events[0]["oldPath"], "a.js")
        self.assertEqual(events[0]["newPath"], "b.py")

    def test_unrelated_task_is_byte_identical(self):
        other = _write(self.qdir / "pending", "other", _record("other", "Other\nFiles: c.js"))
        before = other.read_bytes()
        resp = self._amend_step1()
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(other.read_bytes(), before)

    def test_claimed_and_finished_dependents_are_left_unchanged(self):
        claimed = _write(
            self.qdir / "pending", "claimed",
            _record("claimed", "Prerequisite: a.js exports runIt", claimedBy="lane-1"),
        )
        finished = _write(self.qdir / "done", "finished", _record("finished", "Prerequisite: a.js exports runIt"))
        claimed_before = claimed.read_bytes()
        finished_before = finished.read_bytes()
        resp = self._amend_step1()
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json()["dependents"]["skipped"], ["claimed"])
        self.assertEqual(claimed.read_bytes(), claimed_before)
        self.assertEqual(finished.read_bytes(), finished_before)
