"""Form limits come from src/acceptance-form-rules.json, read at import from the repo root.

Run:
  cd python/dashboard && python3 -m unittest test_acceptance_form_rules -v
"""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

DASHBOARD = Path(__file__).resolve().parent
REPO_ROOT = DASHBOARD.parents[1]
RULES_FILE = REPO_ROOT / "src" / "acceptance-form-rules.json"

sys.path.insert(0, str(DASHBOARD))

import acceptance_override as ao  # noqa: E402


class FormRulesTest(unittest.TestCase):
    def test_constants_match_the_rules_file(self):
        rules = json.loads(RULES_FILE.read_text(encoding="utf-8"))
        self.assertEqual(ao.MAX_LINES, rules["maxLines"])
        self.assertEqual(ao.MAX_LINE_CHARS, rules["maxLineChars"])

    def test_import_works_from_another_working_directory(self):
        code = (
            "import sys; sys.path.insert(0, sys.argv[1]); "
            "import acceptance_override as ao; "
            "print(ao.MAX_LINES, ao.MAX_LINE_CHARS)"
        )
        with tempfile.TemporaryDirectory() as elsewhere:
            out = subprocess.run(
                [sys.executable, "-c", code, str(DASHBOARD)],
                cwd=elsewhere, capture_output=True, text=True, timeout=60,
            )
        self.assertEqual(out.returncode, 0, out.stderr)
        rules = json.loads(RULES_FILE.read_text(encoding="utf-8"))
        self.assertEqual(out.stdout.split(), [str(rules["maxLines"]), str(rules["maxLineChars"])])

    def test_refusal_reasons_unchanged(self):
        rules = json.loads(RULES_FILE.read_text(encoding="utf-8"))
        n = rules["maxLineChars"]
        self.assertEqual(
            ao._check_lines(["x" * (n + 1)]),
            f"acceptanceCriteria line 1 is over {n} characters",
        )
        self.assertIsNone(ao._check_lines(["x" * n]))
        m = rules["maxLines"]
        self.assertEqual(
            ao._check_lines(["a"] * (m + 1)),
            f"acceptanceCriteria must have at most {m} lines (got {m + 1})",
        )


if __name__ == "__main__":
    unittest.main()
