'''Scan the non-test dashboard Python files for undefined global names.

A function that reads a global name the module neither defines nor imports, and that
is not a builtin, raises NameError only when that code path runs. This uses the
standard library's symtable module to find such names statically, so the bug is caught
when the test runs instead of in a live request.
'''
import ast
import builtins
import symtable
import unittest
from pathlib import Path

DASHBOARD_DIR = Path(__file__).resolve().parent
MODULE_NAMES = {'__name__', '__file__', '__doc__', '__spec__', '__loader__', '__package__', '__builtins__', '__cached__', '__path__'}
KNOWN_NAMES = set(dir(builtins)) | MODULE_NAMES
SKIP_DIRS = {'.venv', '__pycache__'}


def _dashboard_files():
    for path in sorted(DASHBOARD_DIR.rglob('*.py')):
        if path.name.startswith('test_') or path.name.endswith('_test.py'):
            continue
        if SKIP_DIRS.intersection(path.relative_to(DASHBOARD_DIR).parts):
            continue
        yield path


def _tables(table):
    yield table
    for child in table.get_children():
        yield from _tables(child)


def _scan_source(source, label):
    '''Return (label, scope, name) for each undefined global name in source.'''
    try:
        top = symtable.symtable(source, label, 'exec')
    except SyntaxError as exc:
        return [(label, '<module>', 'SyntaxError line %s: %s' % (exc.lineno, exc.msg))]
    findings = []
    for node in ast.walk(ast.parse(source, label)):
        if isinstance(node, ast.ImportFrom) and any(alias.name == '*' for alias in node.names):
            findings.append((label, '<module>', 'star import from %s hides names' % node.module))
    tables = list(_tables(top))
    bound = set(MODULE_NAMES)
    for sym in top.get_symbols():
        if sym.is_assigned() or sym.is_imported():
            bound.add(sym.get_name())
    for table in tables[1:]:
        for sym in table.get_symbols():
            if sym.is_declared_global() and sym.is_assigned():
                bound.add(sym.get_name())
    for table in tables[1:]:
        for sym in table.get_symbols():
            name = sym.get_name()
            if sym.is_referenced() and sym.is_global() and name not in bound and name not in KNOWN_NAMES:
                findings.append((label, table.get_name(), name))
    return findings


class NoUndefinedNamesTest(unittest.TestCase):
    def test_dashboard_files_have_no_undefined_global_names(self):
        findings = []
        for path in _dashboard_files():
            label = path.relative_to(DASHBOARD_DIR).as_posix()
            findings.extend(_scan_source(path.read_text(encoding='utf-8'), label))
        if findings:
            lines = ['%s: %s: %s' % finding for finding in findings]
            self.fail('undefined global names (file: function: name):\n' + '\n'.join(lines))

    def test_sample_with_missing_import_is_reported(self):
        source = 'def f():\n    return helper()\n'
        self.assertEqual(_scan_source(source, 'sample.py'), [('sample.py', 'f', 'helper')])

    def test_sample_with_function_level_import_is_not_reported(self):
        source = 'def f():\n    from os import path as helper\n    return helper\n'
        self.assertEqual(_scan_source(source, 'sample.py'), [])

    def test_removing_detect_main_branch_import_is_reported(self):
        path = DASHBOARD_DIR / 'routes' / 'pipeline_1_more.py'
        text = path.read_text(encoding='utf-8')
        token = '        _detect_main_branch,\n    )\n    import shutil'
        self.assertEqual(text.count(token), 1)
        broken = text.replace(token, '    )\n    import shutil')
        findings = _scan_source(broken, 'routes/pipeline_1_more.py')
        self.assertIn(('routes/pipeline_1_more.py', 'api_git_merge_held_hub_branch_early', '_detect_main_branch'), findings)

    def _mutant_findings(self, token, replacement):
        text = (DASHBOARD_DIR / 'routes' / 'pipeline_1_more.py').read_text(encoding='utf-8')
        self.assertEqual(text.count(token), 1)
        return _scan_source(text.replace(token, replacement), 'routes/pipeline_1_more.py')

    def test_removing_logger_import_is_reported(self):
        findings = self._mutant_findings(
            '        logger,\n        partition_held_hub_branches,\n',
            '        partition_held_hub_branches,\n')
        self.assertIn(('routes/pipeline_1_more.py', 'api_git_merge_held_hub_branch_early', 'logger'), findings)

    def test_removing_partition_import_is_reported(self):
        findings = self._mutant_findings(
            '        partition_held_hub_branches,\n        _detect_main_branch,\n',
            '        _detect_main_branch,\n')
        self.assertIn(('routes/pipeline_1_more.py', 'api_git_merge_held_hub_branch_early', 'partition_held_hub_branches'), findings)

    def test_removing_run_git_import_is_reported(self):
        findings = self._mutant_findings(
            '        _run_git,\n        get_active_repo_root,\n',
            '        get_active_repo_root,\n')
        self.assertIn(('routes/pipeline_1_more.py', 'api_git_merge_held_hub_branch_early', '_run_git'), findings)

    def test_removing_shutil_import_is_reported(self):
        findings = self._mutant_findings(
            '        _detect_main_branch,\n    )\n    import shutil\n    import tempfile\n',
            '        _detect_main_branch,\n    )\n    import tempfile\n')
        self.assertIn(('routes/pipeline_1_more.py', 'api_git_merge_held_hub_branch_early', 'shutil'), findings)

    def test_unmodified_merge_early_view_has_no_finding(self):
        text = (DASHBOARD_DIR / 'routes' / 'pipeline_1_more.py').read_text(encoding='utf-8')
        findings = _scan_source(text, 'routes/pipeline_1_more.py')
        self.assertEqual([f for f in findings if f[1] == 'api_git_merge_held_hub_branch_early'], [])


if __name__ == '__main__':
    unittest.main()
