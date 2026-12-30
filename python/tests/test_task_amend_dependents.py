"""Amending a step's Files line re-points unstarted dependents' Prerequisite lines, through the Flask test client."""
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


def _record(task_id, raw_text, **extra):
    rec = {"id": task_id, "promptContext": {"rawText": raw_text}, "history": []}
    rec.update(extra)
    return rec


class AmendDependentsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.qdir = Path(tmp.name) / "queue"
        (self.qdir / "pending").mkdir(parents=True)
        env = mock.patch.dict(os.environ, {"AGENT_MANAGER_NODES_DIR": str(Path(tmp.name) / "nodes")})
        env.start()
        self.addCleanup(env.stop)
        route = mock.patch.object(routes_task, "_qdir_for_request", lambda body: (self.qdir, None))
        route.start()
        self.addCleanup(route.stop)
        self.client = dash_app.app.test_client()

    def _write(self, task_id, record):
        path = self.qdir / "pending" / f"{task_id}.json"
        path.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
        return path

    def _amend_step1(self):
        self._write("step1", _record("step1", "Step one\nFiles: a.js"))
        return self.client.post("/api/task/pending/step1/amend", json={"reason": "file moved", "files": ["b.py"]})

    def test_amend_repoints_unstarted_dependent(self):
        step2 = self._write("step2", _record("step2", "Step two\nPrerequisite: a.js exports runIt"))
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
        self.assertEqual(events[0]["oldPrerequisiteLine"], "Prerequisite: a.js exports runIt")

    def test_unrelated_and_claimed_tasks_are_untouched(self):
        unrelated = self._write("unrelated", _record("unrelated", "Unrelated work\nFiles: x.js"))
        claimed = self._write("claimed", _record("claimed", "Step three\nPrerequisite: a.js exports runIt", claimedBy="lane-1"))
        before = {p: p.read_bytes() for p in (unrelated, claimed)}
        resp = self._amend_step1()
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json()["dependents"]["skipped"], ["claimed"])
        for path, data in before.items():
            self.assertEqual(path.read_bytes(), data)


if __name__ == "__main__":
    unittest.main()
