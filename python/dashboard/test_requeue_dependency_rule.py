"""The adhoc requeue asks the lanes' own dependency rule (src/dependency-release.js), 2026-12-13.

Run: .venv/bin/python -m unittest python.dashboard.test_requeue_dependency_rule -v
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402
import dependency_rule  # noqa: E402

# dep id -> (released?, folder under queue/, record)
CASES = {
    "dep-hand-merged": (True, "done", {"status": "done"}),   # only the commit trailer on origin/main says so
    "dep-merged": (True, "done", {"mergedAt": "2026-12-13T00:00:00Z"}),
    "dep-empty-implemented-noop": (False, "done", {"domain": "adhoc", "terminalDisposition": "noop", "adhocResolution": "implemented"}),
    "dep-stacked-piece": (True, "done", {"stacked": {"branch": "agent/hub"}}),
    "dep-nested-hub-built": (True, "coordinating", {"stacked": {"branch": "agent/hub"}, "subTasks": [{"status": "pending-merge"}]}),
    "dep-replaced-by-redo": (True, None, None),
    "dep-archived": (True, "done/_archived/2026-11", {"mergedAt": "2026-11-13T00:00:00Z"}),
    "dep-superseded-folder": (False, "done/_superseded", {"mergedAt": "2026-11-13T00:00:00Z"}),
}


class RequeueUsesTheDependencyRule(unittest.TestCase):
    def setUp(self):
        self.pipe = Path(tempfile.mkdtemp())
        self.q = self.pipe / "queue"
        self.client = app.app.test_client()
        repo = self.pipe / "repo"
        repo.mkdir()
        env = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}
        for args in (["init", "-q", "-b", "main"], ["commit", "-q", "--allow-empty", "-m", "by hand\n\nTask: dep-hand-merged (adhoc/manual)"],
                     ["update-ref", "refs/remotes/origin/main", "HEAD"]):
            subprocess.run(["git", "-C", str(repo), *args], check=True, env=env, capture_output=True)
        for target, value in (("queue_dir", self.q), ("get_active_repo_root", str(repo))):
            p = mock.patch.object(app, target, return_value=value)
            p.start()
            self.addCleanup(p.stop)
        for dep, (_, folder, record) in CASES.items():
            if folder:
                self.put(folder, dep, record)
        self.repo = repo
        self.put("done", "adhoc-redo-x", {"mergedAt": "2026-12-13T00:00:00Z", "replaces": ["dep-replaced-by-redo"]})

    def put(self, folder, task_id, record):
        d = self.q / folder
        d.mkdir(parents=True, exist_ok=True)
        (d / f"{task_id}.json").write_text(json.dumps({"id": task_id, **record}))

    def requeue(self, task_id, deps):
        self.put("adhoc", task_id, {"domain": "adhoc", "source": "manual", "title": "t", "status": "pending", "dependsOn": deps, "history": []})
        return self.client.post(f"/api/task/adhoc/{task_id}/requeue", json={})

    def test_each_case_moves_or_is_held_as_the_lanes_would(self):
        for n, (dep, (released, _, _)) in enumerate(CASES.items()):
            with self.subTest(dep=dep):
                task_id = f"adhoc-waiting-{n}"
                r = self.requeue(task_id, [dep])
                self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
                self.assertEqual((self.q / "pending" / f"{task_id}.json").is_file(), released)
                self.assertEqual((self.q / "adhoc" / f"{task_id}.json").is_file(), not released)
                if not released:
                    self.assertEqual(r.get_json()["unmet"], [dep])

    def test_a_rule_that_cannot_run_changes_nothing_and_says_why(self):
        with mock.patch.object(dependency_rule, "released", side_effect=RuntimeError("node is missing")):
            r = self.requeue("adhoc-waiting", ["dep-merged"])
        self.assertEqual(r.status_code, 503)
        self.assertIn("node is missing", r.get_data(as_text=True))
        self.assertTrue((self.q / "adhoc" / "adhoc-waiting.json").is_file())
        self.assertFalse((self.q / "pending" / "adhoc-waiting.json").exists())

    def test_the_task_list_shows_the_same_answer(self):
        self.put("adhoc", "adhoc-waiting", {"domain": "adhoc", "dependsOn": list(CASES)})
        # the list asks by the repo projects.json registers for the pipeline dir
        registry = self.pipe / "projects.json"
        registry.write_text(json.dumps([{"repoRoot": str(self.repo), "pipelineDir": str(self.pipe)}]))
        with mock.patch.dict(os.environ, {"AGENT_MANAGER_PROJECTS_PATH": str(registry)}):
            rows = self.client.get("/api/adhoc-tasks").get_json()["tasks"]
        row = next(t for t in rows if t["id"] == "adhoc-waiting")
        self.assertEqual({d["id"]: d["satisfied"] for d in row["dependsOn"]}, {dep: c[0] for dep, c in CASES.items()})

    def test_a_missing_cli_is_an_error_not_an_answer(self):
        with mock.patch.object(dependency_rule, "_CLI", str(self.pipe / "nowhere.js")):
            with self.assertRaises(RuntimeError):
                dependency_rule.released(self.pipe, ["dep-merged"])
        with mock.patch.object(dependency_rule.subprocess, "run", side_effect=FileNotFoundError("node")):
            with self.assertRaises(RuntimeError):
                dependency_rule.released(self.pipe, ["dep-merged"])


if __name__ == "__main__":
    unittest.main()
