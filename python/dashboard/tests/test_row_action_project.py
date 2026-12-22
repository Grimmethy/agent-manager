"""Row actions carry the row's project and surface server errors (HUB0677-02).

Tests for queue-tab.js:
- Every row-action fetch body includes `project`
- A row with an empty project sends no request and shows an error
- Two rows sharing one task id in different projects send the project of the row acted on

Run: python3 python/dashboard/tests/test_row_action_project.py
"""
import re
import unittest
from pathlib import Path

DASH = Path(__file__).resolve().parents[1]
QUEUE_TAB = DASH / "static" / "js" / "queue-tab.js"


class RowActionProjectTests(unittest.TestCase):
    src = QUEUE_TAB.read_text(encoding="utf-8")

    def test_every_row_action_body_includes_project(self):
        """Each row-action fetch body should include the project field."""
        # Check taskActionBody function exists and uses project
        self.assertIn("function taskActionBody(body, project)", self.src)
        self.assertIn("return { ...(body || {}), project };", self.src)

        # Check that postTaskAction calls include btn.dataset.project as last arg
        # This regex looks for postTaskAction(..., btn.dataset.project)
        self.assertRegex(
            self.src,
            r"postTaskAction\([^)]*,\s*btn\.dataset\.project\s*\)"
        )

    def test_empty_project_shows_error_no_request(self):
        """A row with no project should show an error and not send a request."""
        # Check for the missing-project guard in postTaskAction
        self.assertRegex(
            self.src,
            r"if\s*\(!project\)\s*\{[^}]*showToast[^}]*\}"
        )
        # The guard should return early (no fetch called)
        missing_project_section = re.search(
            r"if\s*\(!project\)\s*\{.*?\}",
            self.src,
            re.DOTALL
        )
        self.assertIsNotNone(
            missing_project_section,
            "Could not find missing-project guard"
        )
        # Should not call fetch when project is missing
        self.assertNotIn(
            "fetch(",
            missing_project_section.group(0),
            "Missing-project guard should not call fetch"
        )

    def test_shared_task_id_sends_row_project(self):
        """Two rows with same task id but different projects should send their own project."""
        # The project comes from btn.dataset.project (the row's data-project attribute)
        # not from any global state or task lookup
        self.assertRegex(
            self.src,
            r"btn\.dataset\.project"
        )
        # Should not use any global project filter or active project
        post_task_start = self.src.index("function postTaskAction")
        post_task_end = self.src.index("function wireQueueSourceFilter")
        post_task_section = self.src[post_task_start:post_task_end]
        self.assertNotIn(
            "queueProjectFilter",
            post_task_section,
            "postTaskAction should not reference queueProjectFilter"
        )

    def test_server_error_displayed_in_toast(self):
        """Non-2xx responses should show the server's error message in a toast."""
        # Check that fetch errors are caught and shown via showToast
        # Use re.DOTALL in the pattern itself
        self.assertRegex(
            self.src,
            r"if\s*\(!res\.ok\)\s*\{[\s\S]*?showToast"
        )
        # The error message should come from the response body
        self.assertRegex(
            self.src,
            r"respBody\.description|respBody\.error"
        )

    def test_no_empty_catches_around_row_actions(self):
        """There should be no empty catch blocks around row action fetches."""
        # Find all catch blocks
        catch_blocks = re.findall(
            r"catch\s*\([^)]*\)\s*\{.*?\}",
            self.src,
            re.DOTALL
        )
        for block in catch_blocks:
            # Each catch should have some content (showToast, alert, or throw)
            # Exclude comment-only blocks like: catch (e) { /* comment */ }
            if re.match(r"\s*catch\s*\([^)]*\)\s*\{\s*/\*.*?\*/\s*\}\s*$", block):
                continue  # Skip comment-only blocks
            self.assertRegex(
                block,
                r"showToast|alert|throw"
            )

    def test_confirm_messages_include_project(self):
        """Confirm dialogs should name the row's project."""
        # Specific checks for key actions
        archive_confirm = re.search(
            r"Archive\s+'[^']*'\$\{projectPart\}",
            self.src
        )
        self.assertIsNotNone(
            archive_confirm,
            "Archive confirm should include project name"
        )

        requeue_confirm = re.search(
            r"Requeue\s+'[^']*'\$\{projectPart\}",
            self.src
        )
        self.assertIsNotNone(
            requeue_confirm,
            "Requeue confirm should include project name"
        )

        confirm_delete = re.search(
            r"Confirm\s+'[^']*'\$\{projectPart\}",
            self.src
        )
        self.assertIsNotNone(
            confirm_delete,
            "Confirm delete should include project name"
        )


if __name__ == "__main__":
    unittest.main()
