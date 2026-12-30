"""Row actions act on the row's own project (dashboard-across-all-repos FF-1/1c, HUB0677-01).

routes/task.py _project_root_for turns the project LABEL a queue row carries into the registered repoRoot that _qdir_for_request resolves, and queue-tab.js
sends that label from every row action. Run: python3 python/dashboard/tests/test_row_project.py"""
import importlib.util
import re
import sys
import types
import unittest
from pathlib import Path

DASH = Path(__file__).resolve().parents[1]
ROUTE_FILE = DASH / "routes" / "task.py"
QUEUE_TAB = DASH / "static" / "js" / "queue-tab.js"

REGISTRY = [
    {"label": "questforge", "repoRoot": "/repos/questforge", "pipelineDir": "/repos/questforge-pipeline"},
    {"label": "trade-calculator", "repoRoot": "/repos/trade-calculator", "pipelineDir": "/repos/trade-calculator-pipeline"},
    "not-a-dict",
    {"label": "no-root"},
]

_fake_app = types.ModuleType("app")
_fake_app.read_project_registry = lambda: list(REGISTRY)
sys.modules["app"] = _fake_app

spec = importlib.util.spec_from_file_location("task_routes_under_test", ROUTE_FILE)
mod = importlib.util.module_from_spec(spec)
sys.path.insert(0, str(DASH))
spec.loader.exec_module(mod)


class ProjectRootForTests(unittest.TestCase):
    def test_a_registered_label_becomes_its_repo_root(self):
        self.assertEqual(mod._project_root_for("questforge"), "/repos/questforge")
        self.assertEqual(mod._project_root_for("trade-calculator"), "/repos/trade-calculator")

    def test_active_means_the_active_project(self):
        self.assertIsNone(mod._project_root_for("active"))

    def test_a_path_is_unchanged(self):
        self.assertEqual(mod._project_root_for("/repos/questforge"), "/repos/questforge")

    def test_an_unknown_label_is_unchanged_so_it_still_404s(self):
        self.assertEqual(mod._project_root_for("nope"), "nope")
        self.assertEqual(mod._project_root_for("no-root"), "no-root")

    def test_empty_values_pass_through(self):
        self.assertIsNone(mod._project_root_for(None))
        self.assertEqual(mod._project_root_for(""), "")

    def test_qdir_for_request_resolves_the_label_before_resolve_scope(self):
        src = ROUTE_FILE.read_text(encoding="utf-8")
        body = src[src.index("def _qdir_for_request("):]
        body = body[: body.index("\ndef ", 10)]
        self.assertRegex(body, r"project = _project_root_for\(project or request\.args\.get\(\"project\"\)")


class QueueTabRowActionTests(unittest.TestCase):
    src = QUEUE_TAB.read_text(encoding="utf-8")

    def test_every_row_action_button_carries_the_rows_project(self):
        for cls in ["task-archive-btn", "task-requeue-btn", "task-done-btn", "task-rereview-btn", "task-staleness-keep-btn",
                    "task-context-trim-keep-btn", "task-confirm-delete-btn", "task-apply-btn"]:
            buttons = re.findall(r'<button[^>]*class="secondary ' + re.escape(cls) + r'"[^>]*>', self.src)
            self.assertTrue(buttons, cls)
            for b in buttons:
                self.assertIn('data-project="${escapeAttr(t.project || \'\')}"', b, cls)

    def test_every_row_action_call_passes_the_buttons_project(self):
        calls = re.findall(r"postTaskAction\(state, btn\.dataset\.id, '([a-z-]+)'.*?\)\s*;", self.src, re.S)
        self.assertEqual(sorted(set(calls)), sorted(["archive", "done", "staleness-keep", "context-trim-keep", "confirm", "rereview", "requeue", "apply"]))
        n_calls = len(re.findall(r"postTaskAction\(state, btn\.dataset\.id,", self.src))
        n_with_project = len(re.findall(r"postTaskAction\(state, btn\.dataset\.id, '[a-z-]+',(?:[^;]|\n)*?, undefined, btn\.dataset\.project\)", self.src))
        self.assertEqual(n_calls, n_with_project)

    def test_the_body_carries_the_project_and_the_force_retry_keeps_it(self):
        self.assertIn("const sendBody = taskActionBody(body, project);", self.src)
        self.assertIn("return postTaskAction(state, id, action, null, { force: true }, project);", self.src)
        self.assertRegex(self.src, r"function taskActionBody\(body, project\) \{\n  if \(!project\) return body \|\| null;\n  return \{ \.\.\.\(body \|\| \{\}\), project \};")


if __name__ == "__main__":
    unittest.main()
