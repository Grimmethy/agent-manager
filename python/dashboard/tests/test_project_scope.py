"""Tests for project_scope.py cross-project task resolution.

Covers:
- Cross-project resolution with ?project= hint
- Single-project fallback without hint
- 404 when task not found in any project
- Project label format validation
"""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent.parent))

from routes import project_scope


class TestResolveTaskAcrossProjects(unittest.TestCase):
    """Test the resolve_task_across_projects function."""

    def setUp(self):
        """Set up test fixtures with temporary directories."""
        self.tmp = Path(tempfile.mkdtemp())
        self.project_a = self.tmp / "project_a"
        self.project_b = self.tmp / "project_b"
        self.project_a.mkdir()
        self.project_b.mkdir()

        # Create queue directories for both projects
        for proj in [self.project_a, self.project_b]:
            for state in ["pending", "blocked", "adhoc"]:
                (proj / "queue" / state).mkdir(parents=True, exist_ok=True)

    def _make_project(self, name, repo_root, label=None):
        """Create a project dict for testing."""
        return {
            "label": label or name,
            "repoRoot": str(repo_root),
            "pipelineDir": str(repo_root / "pipeline"),
            "active": name == "A",
        }

    def _create_task(self, project, state, task_id, title="Test Task"):
        """Create a task file in a project's queue."""
        task_dir = project / "queue" / state
        task_file = task_dir / f"{task_id}.json"
        task_file.parent.mkdir(parents=True, exist_ok=True)
        task_file.write_text(json.dumps({"id": task_id, "title": title, "history": []}))
        return task_file

    def test_cross_project_resolution_with_hint(self):
        """Test that task is found in the hinted project first."""
        # Create tasks in both projects with same id
        self._create_task(self.project_a, "pending", "task-1", "Task in A")
        self._create_task(self.project_b, "pending", "task-1", "Task in B")

        registered = [
            self._make_project("A", self.project_a),
            self._make_project("B", self.project_b),
        ]

        # Resolve with hint for project B
        data, state, label = project_scope.resolve_task_across_projects(
            "task-1", "B", registered, self.project_a / "queue"
        )

        self.assertEqual(data["title"], "Task in B")
        self.assertEqual(state, "pending")
        self.assertEqual(label, "B")

    def test_cross_project_resolution_without_hint(self):
        """Test that task is found by searching all projects when no hint."""
        # Create tasks in both projects with same id
        self._create_task(self.project_a, "pending", "task-2", "Task in A")
        self._create_task(self.project_b, "pending", "task-2", "Task in B")

        registered = [
            self._make_project("A", self.project_a),
            self._make_project("B", self.project_b),
        ]

        # Resolve without hint - should find in active project first
        data, state, label = project_scope.resolve_task_across_projects(
            "task-2", None, registered, self.project_a / "queue"
        )

        # Should find it in the active project (A)
        self.assertEqual(data["title"], "Task in A")
        self.assertEqual(state, "pending")
        self.assertEqual(label, "A")

    def test_task_not_found_raises_project_scope_error(self):
        """Test that ProjectScopeError is raised when task not found in any project."""
        registered = [
            self._make_project("A", self.project_a),
            self._make_project("B", self.project_b),
        ]

        with self.assertRaises(project_scope.ProjectScopeError) as context:
            project_scope.resolve_task_across_projects(
                "nonexistent", None, registered, self.project_a / "queue"
            )

        self.assertIn("not found", str(context.exception))

    def test_searches_all_states_in_project(self):
        """Test that all queue states are searched within a project."""
        # Create task in blocked state
        self._create_task(self.project_a, "blocked", "task-3", "Blocked Task")

        registered = [
            self._make_project("A", self.project_a),
        ]

        data, state, label = project_scope.resolve_task_across_projects(
            "task-3", None, registered, self.project_a / "queue"
        )

        self.assertEqual(data["title"], "Blocked Task")
        self.assertEqual(state, "blocked")

    def test_searches_archived_states(self):
        """Test that archived states are searched."""
        # Create task in archived state
        archived_dir = self.project_a / "queue" / "done" / "_archived_no_action"
        archived_dir.mkdir(parents=True, exist_ok=True)
        task_file = archived_dir / "task-4.json"
        task_file.write_text(json.dumps({"id": "task-4", "title": "Archived Task", "history": []}))

        registered = [
            self._make_project("A", self.project_a),
        ]

        data, state, label = project_scope.resolve_task_across_projects(
            "task-4", None, registered, self.project_a / "queue"
        )

        self.assertEqual(data["title"], "Archived Task")
        self.assertEqual(state, "archived")

    def test_project_hint_not_in_registry_raises_error(self):
        """Test that invalid project hint raises ProjectScopeError."""
        self._create_task(self.project_a, "pending", "task-5", "Task in A")

        registered = [
            self._make_project("A", self.project_a),
        ]

        # Hint for non-existent project should raise error
        with self.assertRaises(project_scope.ProjectScopeError):
            project_scope.resolve_task_across_projects(
                "task-5", "nonexistent", registered, self.project_a / "queue"
            )

    def test_empty_registered_projects_falls_back_to_active(self):
        """Test behavior with empty project list falls back to active queue."""
        self._create_task(self.project_a, "pending", "task-6", "Task in A")

        registered = []

        # With no projects, should fall back to active queue
        data, state, label = project_scope.resolve_task_across_projects(
            "task-6", None, registered, self.project_a / "queue"
        )

        self.assertEqual(data["title"], "Task in A")
        self.assertEqual(state, "pending")
        self.assertEqual(label, "active")

    def test_returns_tuple_not_dataclass(self):
        """Test that the function returns a tuple, not a dataclass."""
        self._create_task(self.project_a, "pending", "task-7", "Task 7")

        registered = [
            self._make_project("A", self.project_a),
        ]

        result = project_scope.resolve_task_across_projects(
            "task-7", None, registered, self.project_a / "queue"
        )

        # Should be a 3-tuple
        self.assertIsInstance(result, tuple)
        self.assertEqual(len(result), 3)
        data, state, label = result
        self.assertEqual(data["title"], "Task 7")


if __name__ == "__main__":
    unittest.main()
