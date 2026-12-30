"""Overlap guard for POST /api/internal/chat/register-repo (pipeline dir = <root>-pipeline)."""

import os
import sys
import tempfile
import unittest

DASHBOARD_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if DASHBOARD_DIR not in sys.path:
    sys.path.insert(0, DASHBOARD_DIR)

# routes.internal_chat imports flask at module load; load only the two pure helpers from its source so this runs without flask.
import ast  # noqa: E402

_SRC_PATH = os.path.join(DASHBOARD_DIR, "routes", "internal_chat.py")
with open(_SRC_PATH, encoding="utf-8") as _fh:
    _tree = ast.parse(_fh.read(), _SRC_PATH)
_helpers = [n for n in _tree.body if isinstance(n, ast.FunctionDef) and n.name in ("_paths_overlap", "_pipeline_overlap_conflict")]
_ns = {"os": os}
exec(compile(ast.Module(body=_helpers, type_ignores=[]), _SRC_PATH, "exec"), _ns)
_paths_overlap = _ns["_paths_overlap"]
_pipeline_overlap_conflict = _ns["_pipeline_overlap_conflict"]


def _entry(root):
    return {"repoRoot": root, "pipelineDir": root + "-pipeline", "domainsPath": os.path.join(root + "-pipeline", "task-domains.json")}


class PipelineOverlapTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = os.path.realpath(self._tmp.name)
        self.x = os.path.join(self.base, "x")

    def tearDown(self):
        self._tmp.cleanup()

    def _conflict(self, new_root, registered):
        new_root = os.path.normpath(os.path.abspath(new_root))
        return _pipeline_overlap_conflict(new_root, new_root + "-pipeline", registered)

    def test_registering_pipeline_dir_of_existing_repo_is_rejected(self):
        registered = [_entry(self.x)]
        self.assertEqual(self._conflict(self.x + "-pipeline", registered), self.x)

    def test_sibling_with_shared_prefix_is_accepted(self):
        registered = [_entry(self.x)]
        self.assertIsNone(self._conflict(self.x + "-evil", registered))

    def test_nested_root_inside_existing_repo_is_rejected(self):
        registered = [_entry(self.x)]
        self.assertEqual(self._conflict(os.path.join(self.x, "sub"), registered), self.x)

    def test_reregistering_same_root_is_not_a_conflict(self):
        registered = [_entry(self.x)]
        self.assertIsNone(self._conflict(self.x, registered))

    def test_trailing_slash_and_dotdot_normalize_to_same_root(self):
        registered = [_entry(self.x)]
        self.assertIsNone(self._conflict(self.x + os.sep + ".." + os.sep + "x" + os.sep, registered))

    def test_distinct_pipeline_dirs_for_x_and_x_evil(self):
        self.assertNotEqual(self.x + "-pipeline", self.x + "-evil" + "-pipeline")
        self.assertFalse(_paths_overlap(self.x + "-pipeline", self.x + "-evil-pipeline"))

    def test_paths_overlap_is_component_wise(self):
        self.assertFalse(_paths_overlap(self.x, self.x + "-evil"))
        self.assertTrue(_paths_overlap(self.x, os.path.join(self.x, "a")))


if __name__ == "__main__":
    unittest.main()
