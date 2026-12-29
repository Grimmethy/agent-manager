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


class TestDocsIndexExemption(unittest.TestCase):
    def test_index_pages_are_exempt_from_design_match(self):
        self.assertFalse(safe._design_match("docs/index/agent-manager-docs-design.md"))
        self.assertFalse(safe._design_match("docs/index/agent-manager-docs-adr.md"))

    def test_paths_that_only_look_like_index_pages_still_match(self):
        self.assertTrue(safe._design_match("docs/design.md"))
        self.assertTrue(safe._design_match("docs/index-design.md"))
        self.assertTrue(safe._design_match("docs/indexes/agent-design.md"))
        self.assertTrue(safe._design_match("src/docs/index/design.md"))

    def test_index_lookalike_is_not_docs_only(self):
        self.assertNotEqual(safe.classify_changes([("A", "docs/indexes/agent-design.md")]), "docs-only")


if __name__ == "__main__":
    unittest.main()
