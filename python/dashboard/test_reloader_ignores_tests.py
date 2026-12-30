"""Acceptance checks for the reloader exclusion of test files in app.py's app.run call.

Reads app.py as source (no import, so no server or live system is touched).

Run: .venv/bin/python -m unittest python.dashboard.test_reloader_ignores_tests -v
"""
import ast
import fnmatch
import unittest
from pathlib import Path

APP = Path(__file__).resolve().parent / "app.py"


def _run_call_and_gate_line():
    tree = ast.parse(APP.read_text(encoding="utf-8"))
    run_calls = []
    gate_lines = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        f = node.func
        if (isinstance(f, ast.Attribute) and f.attr == "run"
                and isinstance(f.value, ast.Name) and f.value.id == "app"):
            run_calls.append(node)
        if isinstance(f, ast.Name) and f.id == "install_gate":
            gate_lines.append(node.lineno)
    run_call = max(run_calls, key=lambda n: n.lineno) if run_calls else None
    gate_line = max(gate_lines) if gate_lines else None
    return run_call, gate_line


class ReloaderExcludeTest(unittest.TestCase):
    def setUp(self):
        self.run_call, self.gate_line = _run_call_and_gate_line()
        self.assertIsNotNone(self.run_call, "app.run call not found in app.py")
        self.kw = {k.arg: k.value for k in self.run_call.keywords}
        self.patterns = ast.literal_eval(self.kw["exclude_patterns"])

    def _excluded(self, path):
        return any(fnmatch.fnmatchcase(path, p) for p in self.patterns)

    def test_patterns_match_test_files_at_both_depths(self):
        self.assertTrue(self._excluded("/repo/python/dashboard/test_x.py"))
        self.assertTrue(self._excluded("/repo/python/dashboard/routes/test_x.py"))

    def test_patterns_do_not_match_app_routes_task_or_reload_hold(self):
        for p in ("/repo/python/dashboard/app.py",
                  "/repo/python/dashboard/routes/task.py",
                  "/repo/python/dashboard/reload_hold.py"):
            self.assertFalse(self._excluded(p), p)

    def test_app_run_passes_exclude_patterns_and_keeps_reloader(self):
        self.assertIn("exclude_patterns", self.kw)
        self.assertTrue(self.patterns)
        self.assertIs(ast.literal_eval(self.kw["use_reloader"]), True)

    def test_reload_hold_gate_still_installed_before_app_run(self):
        self.assertIsNotNone(self.gate_line, "install_gate() call not found")
        self.assertLess(self.gate_line, self.run_call.lineno)


if __name__ == "__main__":
    unittest.main()
