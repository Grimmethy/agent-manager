"""Integration tests for task-anywhere and work-log route behavior.

Verifies that the routes accept ?project= query parameter and correctly
resolve tasks across projects.
"""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent.parent))


class TestTaskAnywhereRouteProjectHint(unittest.TestCase):
    """Test task-anywhere route with ?project= query parameter."""

    def setUp(self):
        """Set up test fixtures."""
        self.tmp = Path(tempfile.mkdtemp())
        self.project_a = self.tmp / "project_a"
        self.project_b = self.tmp / "project_b"
        self.project_a.mkdir()
        self.project_b.mkdir()

        # Create queue directories
        for proj in [self.project_a, self.project_b]:
            for state in ["pending", "blocked", "adhoc"]:
                (proj / "queue" / state).mkdir(parents=True, exist_ok=True)

    def _create_task(self, project, state, task_id, title="Test Task"):
        """Create a task file in a project's queue."""
        task_dir = project / "queue" / state
        task_file = task_dir / f"{task_id}.json"
        task_file.parent.mkdir(parents=True, exist_ok=True)
        task_file.write_text(json.dumps({"id": task_id, "title": title, "history": []}))
        return task_file

    def _mock_app(self):
        """Create a mock Flask app with necessary attributes."""
        app = mock.MagicMock()
        app.queue_dir.return_value = self.project_a / "queue"
        app.get_active_repo_root.return_value = str(self.project_a)
        return app

    def test_task_anywhere_accepts_project_query_parameter(self):
        """Test that task-anywhere route accepts ?project= query parameter."""
        from flask import Flask, request
        from routes.task_anywhere_1_more import api_task_anywhere

        app = Flask(__name__)

        # Create task in project B
        self._create_task(self.project_b, "pending", "task-1", "Task in B")

        with app.test_request_context("/task-anywhere/1?project=B"):
            # Mock the dependencies
            with mock.patch("routes.task_anywhere_1_more.branch_projects") as mock_bp, \
                 mock.patch("routes.task_anywhere_1_more.project_scope") as mock_ps:
                mock_bp.registered_projects.return_value = [
                    {"label": "A", "repoRoot": str(self.project_a), "pipelineDir": str(self.project_a / "pipeline")},
                    {"label": "B", "repoRoot": str(self.project_b), "pipelineDir": str(self.project_b / "pipeline")},
                ]
                mock_ps.resolve_task_across_projects.return_value = (
                    {"id": "task-1", "title": "Task in B"},
                    "pending",
                    "B",
                )

                result = api_task_anywhere("task-1")

                # Verify project_scope was called with project hint
                mock_ps.resolve_task_across_projects.assert_called_once()
                call_args = mock_ps.resolve_task_across_projects.call_args
                self.assertEqual(call_args[0][1], "B")  # project_hint is second arg

    def test_task_anywhere_falls_back_without_project_hint(self):
        """Test that task-anywhere falls back to active project without hint."""
        from flask import Flask
        from routes.task_anywhere_1_more import api_task_anywhere

        app = Flask(__name__)

        # Create task in project A (active)
        self._create_task(self.project_a, "pending", "task-2", "Task in A")

        with app.test_request_context("/task-anywhere/2"):
            with mock.patch("routes.task_anywhere_1_more.branch_projects") as mock_bp, \
                 mock.patch("routes.task_anywhere_1_more.project_scope") as mock_ps:
                mock_bp.registered_projects.return_value = [
                    {"label": "A", "repoRoot": str(self.project_a), "pipelineDir": str(self.project_a / "pipeline")},
                ]
                mock_ps.resolve_task_across_projects.return_value = (
                    {"id": "task-2", "title": "Task in A"},
                    "pending",
                    "A",
                )

                result = api_task_anywhere("task-2")

                # Verify project_scope was called with None hint
                call_args = mock_ps.resolve_task_across_projects.call_args
                self.assertIsNone(call_args[0][1])  # project_hint is second arg

    def test_task_anywhere_returns_404_when_not_found(self):
        """Test that task-anywhere returns 404 when task not found."""
        from flask import Flask, abort
        from routes.task_anywhere_1_more import api_task_anywhere

        app = Flask(__name__)

        with app.test_request_context("/task-anywhere/999"):
            with mock.patch("routes.task_anywhere_1_more.branch_projects") as mock_bp, \
                 mock.patch("routes.task_anywhere_1_more.project_scope") as mock_ps:
                mock_bp.registered_projects.return_value = [
                    {"label": "A", "repoRoot": str(self.project_a), "pipelineDir": str(self.project_a / "pipeline")},
                ]
                # Simulate ProjectScopeError (has code attribute)
                from werkzeug.exceptions import HTTPException
                error = HTTPException()
                error.code = 404
                error.description = "task not found"
                mock_ps.resolve_task_across_projects.side_effect = error

                with self.assertRaises(SystemExit):
                    # Flask's abort raises SystemExit in test client
                    api_task_anywhere("task-999")


class TestWorkLogRouteProjectHint(unittest.TestCase):
    """Test work-log route with ?project= query parameter."""

    def test_work_log_accepts_project_query_parameter(self):
        """Test that work-log route accepts ?project= query parameter."""
        from flask import Flask
        from routes.work_log import api_work_log

        app = Flask(__name__)

        with app.test_request_context("/work-log?project=B"):
            # Mock the necessary dependencies
            with mock.patch("routes.work_log.branch_projects") as mock_bp, \
                 mock.patch("routes.work_log.project_scope") as mock_ps:
                mock_bp.registered_projects.return_value = [
                    {"label": "A", "repoRoot": "/path/to/a", "pipelineDir": "/path/to/a/pipeline"},
                    {"label": "B", "repoRoot": "/path/to/b", "pipelineDir": "/path/to/b/pipeline"},
                ]

                # Mock the work log function
                mock_ps.resolve_task_across_projects.return_value = (
                    {"id": "task-1", "title": "Task 1"},
                    "pending",
                    "B",
                )

                result = api_work_log("task-1")

                # Verify project_scope was called
                mock_ps.resolve_task_across_projects.assert_called_once()
                call_args = mock_ps.resolve_task_across_projects.call_args
                self.assertEqual(call_args[0][1], "B")  # project_hint is second arg


if __name__ == "__main__":
    unittest.main()
