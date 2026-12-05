"""patch_verdict_cache must refuse a patch when the caller's scope or head SHA does not match the cached entry."""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import branch_projects as bp  # noqa: E402


class PatchVerdictCacheTests(unittest.TestCase):
    def setUp(self):
        with bp._lock:
            bp._state["cache"].clear()
            bp._state["cache"]["/repo"] = {
                "at": 123.0,
                "branches": [{"branch": "agent/x", "headSha": "abc", "verdict": None, "stale": True}],
                "error": None,
                "pipelineDir": "/pipe",
            }
        self.scope = {"repoRoot": "/repo", "pipelineDir": "/pipe", "label": "p"}

    def _row(self):
        return bp._state["cache"]["/repo"]["branches"][0]

    def test_matching_scope_and_sha_patches(self):
        err = bp.patch_verdict_cache(self.scope, "agent/x", "merge", ["ok"], "abc")
        self.assertIsNone(err)
        self.assertEqual(self._row()["verdict"], "merge")
        self.assertEqual(self._row()["reasons"], ["ok"])
        self.assertFalse(self._row()["stale"])
        self.assertEqual(bp._state["cache"]["/repo"]["at"], 0.0)

    def test_mismatched_pipeline_dir_is_refused(self):
        scope = dict(self.scope, pipelineDir="/other")
        err = bp.patch_verdict_cache(scope, "agent/x", "merge", [], "abc")
        self.assertIsNotNone(err)
        self.assertIsNone(self._row()["verdict"])
        self.assertTrue(self._row()["stale"])

    def test_mismatched_head_sha_is_refused(self):
        err = bp.patch_verdict_cache(self.scope, "agent/x", "merge", [], "def")
        self.assertIsNotNone(err)
        self.assertIsNone(self._row()["verdict"])
        self.assertTrue(self._row()["stale"])


if __name__ == "__main__":
    unittest.main()
