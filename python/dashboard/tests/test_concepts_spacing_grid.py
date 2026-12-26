"""Source-assertion tests pinning the 4px spacing grid on the Concepts tab.

These read the two dashboard files directly (no browser), so they fail on the
pre-fix sources (off-grid UA-default button padding, inline margin-top:6px on the
ghost-telemetry line) and pass once the grid values are in place.
"""

import re
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
INDEX = REPO / "python/dashboard/templates/index.html"
JS = REPO / "python/dashboard/static/js/concepts-and-adhoc-tab.js"


def px_values(decl):
    return [int(v) for v in re.findall(r"(\d+)px", decl)]


class ConceptsSpacingGridTest(unittest.TestCase):
    def setUp(self):
        self.index = INDEX.read_text(encoding="utf-8")
        self.js = JS.read_text(encoding="utf-8")

    def test_base_button_padding_is_on_grid(self):
        m = re.search(r":where\(button\) \{ padding: ([^;]+);", self.index)
        self.assertIsNotNone(m, "base :where(button) padding rule is missing")
        values = px_values(m.group(1))
        self.assertTrue(values, "no px values in button padding")
        for v in values:
            self.assertEqual(v % 4, 0, f"button padding {v}px is off the 4px grid")

    def test_base_button_padding_every_side_is_explicit_px_on_grid(self):
        # Every token must be an explicit px length on the grid; a bare 0, an em value
        # or a dropped side would slip past the px-only check above.
        m = re.search(r":where\(button\) \{ padding: ([^;]+);", self.index)
        self.assertIsNotNone(m, "base :where(button) padding rule is missing")
        tokens = m.group(1).split()
        self.assertTrue(tokens, "empty button padding declaration")
        for tok in tokens:
            self.assertRegex(tok, r"^\d+px$", f"button padding token '{tok}' is not an explicit px length")
            self.assertEqual(int(tok[:-2]) % 4, 0, f"button padding token '{tok}' is off the 4px grid")

    def test_base_button_rule_has_no_small_text(self):
        m = re.search(r":where\(button\) \{ ([^}]*)\}", self.index)
        self.assertIsNotNone(m)
        self.assertNotIn("font-size", m.group(1))

    def test_ghost_telemetry_margin_is_class_rule_on_grid(self):
        self.assertNotIn('style="margin-top:6px"', self.js)
        m = re.search(r"\.bd-entry \.ghost-telemetry \{ margin-top: (\d+)px; \}", self.index)
        self.assertIsNotNone(m, "ghost-telemetry margin class rule is missing")
        self.assertEqual(int(m.group(1)) % 4, 0)

    def test_ghost_telemetry_margin_rule_declared_exactly_once(self):
        # Removing the rule, or duplicating it with an off-grid value, must fail.
        rules = re.findall(r"\.bd-entry \.ghost-telemetry \{[^}]*\}", self.index)
        self.assertEqual(len(rules), 1, f"ghost-telemetry margin rule must appear once, found {len(rules)}")
        self.assertRegex(rules[0], r"margin-top: \d+px;")

    def test_adhoc_table_footer_and_banner_padding_on_grid(self):
        # Scope to renderAdhocTasksTable, where the footer (12px 4px) and banner (4px 4px)
        # inline paddings live; every inline padding there must be on the 4px grid.
        start = self.js.index("function renderAdhocTasksTable")
        end = self.js.index("async function renderAdhocTasksTab")
        fn = self.js[start:end]
        decls = re.findall(r'style="padding:([^"]+)"', fn)
        self.assertGreaterEqual(len(decls), 2, "footer and banner inline padding not found")
        for d in decls:
            for v in px_values(d):
                self.assertEqual(v % 4, 0, f"adhoc table padding {v}px off the 4px grid in '{d}'")

    def test_two_pixel_card_borders_unchanged(self):
        self.assertIn("border: 2px solid var(--border); border-radius: 8px; padding: 12px;", self.index)
        self.assertIn("border: 2px solid var(--border); border-radius: 10px;", self.index)


if __name__ == "__main__":
    unittest.main()
