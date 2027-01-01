"""Acceptance checks for the reloader exclusion of test files in app.py's app.run call.

Reads app.py as source (no import, so no server or live system is touched).

Run: python3 -m unittest python.dashboard.test_reloader_ignores_tests -v
"""
import ast
import copy
import fnmatch
import unittest
from pathlib import Path

APP = Path(__file__).resolve().parent / "app.py"

TEST_FILE = "/repo/python/dashboard/test_x.py"
NESTED_TEST_FILE = "/repo/python/dashboard/routes/test_x.py"


def _run_call_and_gate_line(tree=None):
    if tree is None:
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


def _excluded_by(patterns, path):
    return any(fnmatch.fnmatchcase(path, p) for p in patterns)


class ReloaderExcludeTest(unittest.TestCase):
    def setUp(self):
        self.run_call, self.gate_line = _run_call_and_gate_line()
        self.assertIsNotNone(self.run_call, "app.run call not found in app.py")
        self.kw = {k.arg: k.value for k in self.run_call.keywords}
        self.patterns = ast.literal_eval(self.kw["exclude_patterns"])

    def _excluded(self, path):
        return _excluded_by(self.patterns, path)

    def test_patterns_match_test_files_at_both_depths(self):
        self.assertTrue(self._excluded(TEST_FILE))
        self.assertTrue(self._excluded(NESTED_TEST_FILE))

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

    def test_use_reloader_is_literal_true_constant(self):
        node = self.kw["use_reloader"]
        self.assertIsInstance(node, ast.Constant)
        self.assertIs(node.value, True)

    def test_exclude_patterns_is_literal_list_of_strings(self):
        node = self.kw["exclude_patterns"]
        self.assertIsInstance(node, ast.List, "exclude_patterns must be a list literal")
        for elt in node.elts:
            self.assertIsInstance(elt, ast.Constant)
            self.assertIsInstance(elt.value, str)

    def test_every_pattern_names_a_test_file(self):
        self.assertTrue(self.patterns)
        for p in self.patterns:
            self.assertIsInstance(p, str)
            self.assertTrue("test_" in p or "tests" in p, p)


class ReloaderExcludeMutantTest(unittest.TestCase):
    """Mutants are built in memory from the real pattern list; app.py is never edited."""

    def setUp(self):
        run_call, _ = _run_call_and_gate_line()
        self.assertIsNotNone(run_call, "app.run call not found in app.py")
        kw = {k.arg: k.value for k in run_call.keywords}
        self.real = ast.literal_eval(kw["exclude_patterns"])
        self.assertTrue(self.real)

    def test_real_patterns_exclude_test_file(self):
        self.assertTrue(_excluded_by(self.real, TEST_FILE))

    def test_mutant_dropping_test_pattern_is_caught(self):
        mutant = [p for p in self.real if "test_" not in p]
        self.assertEqual(len(mutant), len(self.real) - sum("test_" in p for p in self.real))
        self.assertFalse(_excluded_by(mutant, TEST_FILE),
                         "test file still excluded without the test_ pattern")
        self.assertFalse(_excluded_by(mutant, NESTED_TEST_FILE))

    def test_mutant_empty_list_is_caught(self):
        self.assertFalse(_excluded_by([], TEST_FILE))

    def test_mutant_non_matching_pattern_is_caught(self):
        mutant = ["*/nomatch_*.py" if "test_" in p else p for p in self.real]
        self.assertFalse(_excluded_by(mutant, TEST_FILE))

    def test_mutant_overbroad_pattern_is_caught(self):
        mutant = copy.copy(self.real) + ["*"]
        self.assertTrue(_excluded_by(mutant, "/repo/python/dashboard/app.py"),
                        "an overbroad pattern would exclude app.py too; the real list must not")
        self.assertFalse(_excluded_by(self.real, "/repo/python/dashboard/app.py"))


class ReloaderOrderMutantTest(unittest.TestCase):
    def test_reversed_gate_order_is_detected(self):
        src = (
            "app.run(exclude_patterns=['*/test_*.py'], use_reloader=True)\n"
            "install_gate()\n"
        )
        run_call, gate_line = _run_call_and_gate_line(ast.parse(src))
        self.assertIsNotNone(run_call)
        self.assertFalse(gate_line < run_call.lineno,
                         "reversed order must not pass the before-run check")

    def test_correct_gate_order_is_accepted(self):
        src = (
            "install_gate()\n"
            "app.run(exclude_patterns=['*/test_*.py'], use_reloader=True)\n"
        )
        run_call, gate_line = _run_call_and_gate_line(ast.parse(src))
        self.assertLess(gate_line, run_call.lineno)


if __name__ == "__main__":
    unittest.main()
