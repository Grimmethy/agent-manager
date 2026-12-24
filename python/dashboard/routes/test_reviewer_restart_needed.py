"""Unit tests for the merge answer's reviewer restart rule (reviewer_restart_needed in routes/pipeline_1_more.py).

Run: python -m unittest python.dashboard.routes.test_reviewer_restart_needed -v
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))

import routes.pipeline_1_more as pipeline_1_more  # noqa: E402


class ReviewerRestartNeededTest(unittest.TestCase):
    def test_common_script_names_reviewer(self):
        out = pipeline_1_more.reviewer_restart_needed([], ["scripts/agent-manager-common.sh"])
        self.assertIn("reviewer", out)

    def test_unrelated_file_does_not_name_reviewer(self):
        out = pipeline_1_more.reviewer_restart_needed([], ["python/dashboard/static/app.js"])
        self.assertNotIn("reviewer", out)

    def test_lib_script_names_reviewer(self):
        out = pipeline_1_more.reviewer_restart_needed([], ["scripts/lib/some-helper.sh"])
        self.assertIn("reviewer", out)

    def test_reviewer_not_duplicated(self):
        out = pipeline_1_more.reviewer_restart_needed(["reviewer"], ["scripts/review-runner.sh"])
        self.assertEqual(out.count("reviewer"), 1)

    def test_input_list_not_mutated(self):
        original = ["worker-1"]
        out = pipeline_1_more.reviewer_restart_needed(original, ["scripts/orc-common.sh"])
        self.assertEqual(original, ["worker-1"])
        self.assertEqual(out, ["worker-1", "reviewer"])


if __name__ == "__main__":
    unittest.main()
