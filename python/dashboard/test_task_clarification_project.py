"""The needs-clarification answer route finds the project a request names however the caller spells it (2026-12-02).

It used to compare the `project` value to the registry strings (400 'unknown project' for the same directory spelled through a symlink or a trailing slash) and then
looked the queue up by the raw value (404 for a label). Now a label, the registered repoRoot, or the same directory under another spelling all select the registered
project's queue; an unknown value is still a 400 and never falls back to the active project. Sandbox projects only: temp directories, a stubbed registry.

Run: .venv/bin/python -m unittest python.dashboard.test_task_clarification_project -v   (from the repo root)
"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402
from routes.task import _registered_project_entry  # noqa: E402


class AnswerRouteProjectSpellingTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.roots = {}
        for name in ("alpha", "beta"):
            root = self.tmp / name
            (root / ".git").mkdir(parents=True)
            self.roots[name] = str(root.resolve())
        self.alias = str(self.tmp / "beta-alias")          # the same directory as beta, spelled through a symlink
        os.symlink(self.roots["beta"], self.alias)
        self.alpha_q = self.tmp / "alpha-pipe" / "queue"
        self.beta_q = self.tmp / "beta-pipe" / "queue"
        self.registry = [
            {"repoRoot": self.roots["alpha"], "pipelineDir": str(self.tmp / "alpha-pipe"), "label": "alpha"},
            {"repoRoot": self.roots["beta"], "pipelineDir": str(self.tmp / "beta-pipe"), "label": "beta"},
        ]
        self.requeues = []
        for p in (
            mock.patch.object(app, "queue_dir", return_value=self.alpha_q),
            mock.patch.object(app, "get_active_repo_root", return_value=self.roots["alpha"]),
            mock.patch.object(app, "read_project_registry", return_value=self.registry),
            mock.patch.object(app, "_record_manual_requeue", side_effect=lambda task, **kw: self.requeues.append(kw)),
        ):
            p.start()
            self.addCleanup(p.stop)
        self.client = app.app.test_client()

    def put(self, queue, state, task_id):
        d = queue / state
        d.mkdir(parents=True, exist_ok=True)
        (d / f"{task_id}.json").write_text(json.dumps({"id": task_id, "history": [], "needsClarification": {"reason": "design-decision"}}))

    def exists(self, queue, state, task_id):
        return (queue / state / f"{task_id}.json").exists()

    def answer(self, project):
        return self.client.post(f"/api/task/needs-clarification/t1/answer?project={project}", json={"answer": "go"})

    def test_matcher_finds_a_label_the_registered_root_and_the_same_directory_spelled_another_way(self):
        by = lambda v: (_registered_project_entry(v, self.registry) or {}).get("label")
        self.assertEqual(by("beta"), "beta")
        self.assertEqual(by(self.roots["beta"]), "beta")
        self.assertEqual(by(self.alias), "beta")
        self.assertEqual(by(self.roots["beta"] + "/"), "beta")
        self.assertIsNone(by("nowhere"))
        self.assertIsNone(by(""))
        self.assertIsNone(by(None))
        self.assertIsNone(_registered_project_entry("beta", [None, "x", {}]))

    def test_the_registered_root_selects_that_projects_queue(self):
        self.put(self.beta_q, "needs-clarification", "t1")
        r = self.answer(self.roots["beta"])
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self.assertTrue(self.exists(self.beta_q, "adhoc", "t1"))
        self.assertFalse(self.exists(self.beta_q, "needs-clarification", "t1"))

    def test_the_label_selects_that_projects_queue(self):
        self.put(self.beta_q, "needs-clarification", "t1")
        r = self.answer("beta")
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self.assertTrue(self.exists(self.beta_q, "adhoc", "t1"))

    def test_the_same_directory_through_a_symlink_selects_that_projects_queue(self):
        self.put(self.beta_q, "needs-clarification", "t1")
        r = self.answer(self.alias)
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self.assertTrue(self.exists(self.beta_q, "adhoc", "t1"))

    def test_an_unknown_project_is_a_400_that_lists_the_valid_ones_and_touches_no_queue(self):
        self.put(self.alpha_q, "needs-clarification", "t1")
        self.put(self.beta_q, "needs-clarification", "t1")
        r = self.answer("nowhere")
        self.assertEqual(r.status_code, 400)
        self.assertIn("alpha, beta", r.get_data(as_text=True))
        self.assertTrue(self.exists(self.alpha_q, "needs-clarification", "t1"))
        self.assertTrue(self.exists(self.beta_q, "needs-clarification", "t1"))

    def test_the_active_project_by_label_still_acts_on_the_active_queue(self):
        self.put(self.alpha_q, "needs-clarification", "t1")
        r = self.answer("alpha")
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self.assertTrue(self.exists(self.alpha_q, "adhoc", "t1"))


if __name__ == "__main__":
    unittest.main()
