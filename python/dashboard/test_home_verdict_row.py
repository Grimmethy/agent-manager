"""A verdict recorded for a home-project branch shows on its cached row without a list build.

With a matching head SHA, patch_home_verdict_cache patches the row in place and leaves the
cache timestamp alone, so no recompute runs. With a different head SHA it refuses and the row
is left untouched. Everything is in-memory: the list build is mocked.
"""
import copy
import os
import sys
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import app  # noqa: E402

FIXED_AT = 1700000000.0
FIXED_STORED_AT = 1700000000.0
FIXED_DIGEST = "digest-fixed"


def _restore(saved):
    with app._branch_cache_lock:
        app._branch_cache.clear()
        app._branch_cache.update(saved)


class HomeVerdictRowTests(unittest.TestCase):
    def setUp(self):
        with app._branch_cache_lock:
            saved = dict(app._branch_cache)
            app._branch_cache.clear()
            app._branch_cache.update({
                "at": FIXED_AT,
                "stored_at": FIXED_STORED_AT,
                "digest": FIXED_DIGEST,
                "filled": True,
                "branches": [{
                    "branch": "agent/home-x",
                    "headSha": "sha-A",
                    "verdict": None,
                    "reasons": [],
                    "stale": True,
                }],
            })
        self.addCleanup(_restore, saved)
        build = mock.patch.object(app, "_list_unmerged_branches_uncached")
        self.build = build.start()
        self.addCleanup(build.stop)

    def _row(self):
        with app._branch_cache_lock:
            return app._branch_cache["branches"][0]

    def test_matching_head_sha_shows_verdict_on_row_without_list_build(self):
        record = {"source": "manual", "verifiedAt": "2026-12-25T00:00:00Z"}
        err = app.patch_home_verdict_cache("agent/home-x", "merge", ["ok"], "sha-A", record=record)
        self.assertIsNone(err)
        row = self._row()
        self.assertEqual(row["verdict"], "merge")
        self.assertEqual(row["reasons"], ["ok"])
        self.assertFalse(row["stale"])
        self.assertEqual(row["source"], "manual")
        self.assertEqual(row["verifiedAt"], "2026-12-25T00:00:00Z")
        self.build.assert_not_called()
        with app._branch_cache_lock:
            self.assertEqual(app._branch_cache["at"], FIXED_AT)

    def test_different_head_sha_returns_error_and_leaves_row_unchanged(self):
        before = copy.deepcopy(self._row())
        err = app.patch_home_verdict_cache("agent/home-x", "merge", ["ok"], "sha-B",
                                           record={"source": "manual", "verifiedAt": "t"})
        self.assertIsInstance(err, str)
        self.assertIn("head sha mismatch", err)
        self.assertEqual(self._row(), before)
        self.build.assert_not_called()
        with app._branch_cache_lock:
            self.assertEqual(app._branch_cache["at"], FIXED_AT)


if __name__ == "__main__":
    unittest.main()
