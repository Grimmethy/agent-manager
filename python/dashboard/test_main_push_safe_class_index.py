"""The docs/index/ generated pages classify as docs-only; a design doc outside docs/index/ does not.

Fixture path lists only: no live git state.
Run from python/dashboard: .venv/bin/python -m unittest test_main_push_safe_class_index
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import main_push_safe_class as safe  # noqa: E402

INDEX_BRANCH = [
    ("A", "docs/index/agent-manager-docs-adr.md"),
    ("A", "docs/index/agent-manager-docs-design.md"),
    ("A", "docs/index/agent-manager-docs-design-notes.md"),
    ("A", "docs/index/agent-manager-src-forges-game-design-forge.md"),
]


class TestIndexPages(unittest.TestCase):
    def test_index_branch_is_docs_only(self):
        self.assertEqual(safe.classify_changes(INDEX_BRANCH), "docs-only")

    def test_design_doc_outside_index_is_not_docs_only(self):
        self.assertNotEqual(safe.classify_changes([("A", "docs/design.md")]), "docs-only")
        self.assertNotEqual(safe.classify_changes(INDEX_BRANCH + [("A", "docs/design.md")]), "docs-only")


if __name__ == "__main__":
    unittest.main()
