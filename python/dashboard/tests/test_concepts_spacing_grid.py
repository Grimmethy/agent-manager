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

    def test_base_button_rule_has_no_small_text(self):
        m = re.search(r":where\(button\) \{ ([^}]*)\}", self.index)
        self.assertIsNotNone(m)
        self.assertNotIn("font-size", m.group(1))

    def test_ghost_telemetry_margin_is_class_rule_on_grid(self):
        self.assertNotIn('style="margin-top:6px"', self.js)
        m = re.search(r"\.bd-entry \.ghost-telemetry \{ margin-top: (\d+)px; \}", self.index)
        self.assertIsNotNone(m, "ghost-telemetry margin class rule is missing")
        self.assertEqual(int(m.group(1)) % 4, 0)

    def test_two_pixel_card_borders_unchanged(self):
        self.assertIn("border: 2px solid var(--border); border-radius: 8px; padding: 12px;", self.index)
        self.assertIn("border: 2px solid var(--border); border-radius: 10px;", self.index)


if __name__ == "__main__":
    unittest.main()
