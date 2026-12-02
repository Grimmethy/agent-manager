"""Tests for routing clarification project lookup through resolve_project_entry.

Run: python3 -m pytest python/dashboard/tests/test_task_clarification_project.py -v
"""
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from flask import Flask  # noqa: E402

from routes.task import task_bp  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parents[3]


def _make_app(active_repo, other_repo, active_pipe, other_pipe, registry):
    """Build a Flask app with task_bp registered and app.py patched to use `registry`."""
    fake_app = types.ModuleType("app")
    fake_app.PACKAGE_ROOT = REPO_ROOT
    fake_app.read_project_registry = lambda: registry
    fake_app.get_active_repo_root = lambda: str(active_repo)
    fake_app.queue_dir = lambda: active_pipe / "queue"
    fake_app._record_manual_requeue = mock.Mock()
    fake_app.read_json_safe = lambda p: json.loads(p.read_text(encoding="utf-8")) if p.is_file() else None
    # resolve_project_entry is defined in app.py; expose it through the patched module.
    import app as real_app
    fake_app.resolve_project_entry = real_app.resolve_project_entry
    return Flask(__name__), mock.patch.dict(sys.modules, {"app": fake_app})


class ClarificationProjectRoute(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.active_repo = base / "active-repo"
        self.other_repo = base / "other-repo"
        self.active_pipe = base / "active-pipeline"
        self.other_pipe = base / "other-pipeline"
        for d in (self.active_repo, self.other_repo, self.active_pipe, self.other_pipe):
            d.mkdir()
        for pipe in (self.active_pipe, self.other_pipe):
            (pipe / "queue" / "adhoc").mkdir(parents=True)
            (pipe / "queue" / "needs-clarification").mkdir(parents=True)

        self.registry = [
            {
                "repoRoot": str(self.active_repo),
                "pipelineDir": str(self.active_pipe),
                "domainsPath": str(self.active_pipe / "task-domains.json"),
                "label": "active-repo",
            },
            {
                "repoRoot": str(self.other_repo),
                "pipelineDir": str(self.other_pipe),
                "domainsPath": str(self.other_pipe / "task-domains.json"),
                "label": "other-repo",
            },
        ]
        self.app, self._patch = _make_app(
            self.active_repo, self.other_repo, self.active_pipe, self.other_pipe, self.registry
        )
        self._patch.start()
        self.app.register_blueprint(task_bp)
        self.client = self.app.test_client()

    def tearDown(self):
        self._patch.stop()
        self.tmp.cleanup()

    def _seed_nc_task(self, task_id="task-123", project="active-repo"):
        """Place a needs-clarification task file in the right project's queue."""
        if project == "active-repo":
            nc_dir = self.active_pipe / "queue" / "needs-clarification"
        else:
            nc_dir = self.other_pipe / "queue" / "needs-clarification"
        nc_dir.mkdir(parents=True, exist_ok=True)
        record = {
            "id": task_id,
            "title": "Test task",
            "status": "needs-clarification",
            "promptContext": {"rawText": "Do the thing."},
        }
        (nc_dir / f"{task_id}.json").write_text(json.dumps(record), encoding="utf-8")
        return nc_dir

    def _answer(self, task_id, project=None, answer="I decide X"):
        body = {"answer": answer}
        if project is not None:
            body["project"] = project
        return self.client.post(
            f"/api/task/needs-clarification/{task_id}/answer", json=body
        )

    def test_answer_with_label_routes_to_active_project(self):
        """Answering with the project label lands in the active project's adhoc/."""
        self._seed_nc_task()
        resp = self._answer("task-123", project="active-repo")
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        adhoc = self.active_pipe / "queue" / "adhoc"
        self.assertTrue((adhoc / "task-123.json").is_file())

    def test_answer_with_repo_root_routes_to_other_project(self):
        """Answering with the other project's repoRoot lands in that project's adhoc/."""
        self._seed_nc_task(project="other-repo")
        resp = self._answer("task-123", project=str(self.other_repo))
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        adhoc = self.other_pipe / "queue" / "adhoc"
        self.assertTrue((adhoc / "task-123.json").is_file())

    def test_answer_with_query_project_param_uses_other_project(self):
        """?project=<repoRoot> on the URL selects the other project's queue."""
        self._seed_nc_task(project="other-repo")
        resp = self.client.post(
            f"/api/task/needs-clarification/task-123/answer?project={self.other_repo}",
            json={"answer": "I decide X"},
        )
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        adhoc = self.other_pipe / "queue" / "adhoc"
        self.assertTrue((adhoc / "task-123.json").is_file())

    def test_answer_with_unknown_project_returns_400_with_valid_options(self):
        """An unknown project value returns 400 and lists every valid label and repoRoot."""
        self._seed_nc_task()
        resp = self._answer("task-123", project="not-a-real-project")
        self.assertEqual(resp.status_code, 400)
        body = resp.get_json()
        desc = body.get("description", "")
        # Must name both valid labels.
        self.assertIn("active-repo", desc)
        self.assertIn("other-repo", desc)
        # Must name both valid repoRoots.
        self.assertIn(str(self.active_repo), desc)
        self.assertIn(str(self.other_repo), desc)
        # Nothing was written to adhoc/.
        adhoc = self.active_pipe / "queue" / "adhoc"
        self.assertFalse((adhoc / "task-123.json").is_file())


if __name__ == "__main__":
    unittest.main()
