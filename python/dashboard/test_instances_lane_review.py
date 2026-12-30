"""AGENT_MANAGER_LANE_DOES_REVIEW=true: /api/instances shows one row per worker lane and no reviewer rows; any other flag value keeps reviewers.

Run: python3 -m unittest test_instances_lane_review -v   (from python/dashboard)
"""
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402

LANES = [{"id": "worker-a"}, {"id": "worker-b"}]


def _hb(d, lane):
    rec = {"instanceId": lane, "status": "idle", "lastHeartbeat": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "pid": 1}
    (d / f"{lane}.json").write_text(json.dumps(rec))


def _env(value):
    env = {k: v for k, v in os.environ.items() if k != "AGENT_MANAGER_LANE_DOES_REVIEW"}
    if value is not None:
        env["AGENT_MANAGER_LANE_DOES_REVIEW"] = value
    return patch.dict(os.environ, env, clear=True)


class ExpectedIdsWithLaneReviewTest(unittest.TestCase):
    def _expected(self, value):
        with _env(value), patch.object(app, "worker_lane_defs", return_value=LANES), \
                patch.object(app, "get_active_repo_root", return_value="/repo"):
            return app._expected_instance_ids()

    def test_flag_true_drops_reviewers_keeps_watchdog(self):
        ids = self._expected("true")
        self.assertEqual(ids, ["worker-a", "worker-b", "watchdog"])

    def test_flag_unset_or_not_exact_true_keeps_reviewers(self):
        for value in (None, "false", "TRUE", "1"):
            ids = self._expected(value)
            self.assertIn("reviewer", ids, value)
            self.assertIn("watchdog", ids, value)


class ApiInstancesWithLaneReviewTest(unittest.TestCase):
    def _get(self, d, value):
        with _env(value), patch.object(app, "instances_dir", return_value=d), \
                patch.object(app, "worker_lane_defs", return_value=LANES), \
                patch.object(app, "get_active_repo_root", return_value="/repo"):
            app.app.config["TESTING"] = True
            return app.app.test_client().get("/api/instances").get_json()

    def test_flag_true_one_row_per_lane_no_reviewer_rows(self):
        with tempfile.TemporaryDirectory() as t:
            d = Path(t)
            for lane in ("worker-a", "worker-b", "reviewer", "reviewer-p40"):
                _hb(d, lane)
            rows = self._get(d, "true")
            ids = [r["instanceId"] for r in rows]
            self.assertEqual(ids.count("worker-a"), 1)
            self.assertEqual(ids.count("worker-b"), 1)
            self.assertFalse([i for i in ids if i.startswith("reviewer")], ids)

    def test_flag_unset_keeps_reviewer_rows(self):
        with tempfile.TemporaryDirectory() as t:
            d = Path(t)
            for lane in ("worker-a", "reviewer"):
                _hb(d, lane)
            ids = [r["instanceId"] for r in self._get(d, None)]
            self.assertIn("reviewer", ids)


class ApiInstancesLaneMetadataWithLaneReviewTest(unittest.TestCase):
    def test_flag_true_worker_rows_carry_lane_metadata(self):
        defs = [
            {"id": "worker-a", "provider": "cloud", "taskClasses": ["change_review"], "tier": 70},
            {"id": "worker-b", "script": True, "tier": True},
        ]
        with tempfile.TemporaryDirectory() as t:
            d = Path(t)
            for lane in ("worker-a", "worker-b", "reviewer"):
                _hb(d, lane)
            with _env("true"), patch.object(app, "instances_dir", return_value=d), \
                    patch.object(app, "worker_lane_defs", return_value=defs), \
                    patch.object(app, "get_active_repo_root", return_value="/repo"):
                app.app.config["TESTING"] = True
                rows = {r["instanceId"]: r for r in app.app.test_client().get("/api/instances").get_json()}
        self.assertNotIn("reviewer", rows)
        self.assertEqual(rows["worker-a"]["provider"], "cloud")
        self.assertEqual(rows["worker-a"]["taskClasses"], ["change_review"])
        self.assertEqual(rows["worker-a"]["tierB"], 70)
        self.assertEqual(rows["worker-b"]["provider"], "script")
        self.assertIsNone(rows["worker-b"]["tierB"])


if __name__ == "__main__":
    unittest.main()
