"""Restart persistence of the other-project branch cache: the one-time seed and the save after each successful refresh."""
import os
import tempfile
import time
import unittest
from unittest import mock

import branch_projects as bp
from branch_cache_store import save_cache


class PersistTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.path = os.path.join(self._tmp.name, "branch-projects-cache.json")
        self._patches = [
            mock.patch.object(bp, "_cache_path", return_value=self.path),
            mock.patch.object(bp, "_refresh_stale"),
        ]
        for patch in self._patches:
            patch.start()
        self._restart()

    def tearDown(self):
        for patch in self._patches:
            patch.stop()
        self._tmp.cleanup()
        self._restart()

    def _restart(self):
        with bp._lock:
            bp._state["cache"] = {}
            bp._persist["path"] = None
        bp._seeded = False

    def test_a_persisted_list_is_served_with_at_zero_after_restart(self):
        branches = [{"branch": "feature/x", "verdict": "ok"}]
        save_cache(self.path, {"/repos/other": {"at": time.time(), "branches": branches, "error": None}})
        self._restart()  # simulate a process restart
        bp._seed_cache(None)
        entry = bp._state["cache"]["/repos/other"]
        self.assertEqual(entry["at"], 0)
        self.assertEqual(entry["branches"], branches)

    def test_b_corrupt_cache_seeds_empty_without_raising(self):
        with open(self.path, "w", encoding="utf-8") as fh:
            fh.write("{not json")
        bp._seed_cache(None)
        self.assertEqual(bp._state["cache"], {})


if __name__ == "__main__":
    unittest.main()
