"""Tests for cloud_dependency_summary and the Workers route's cloud_dependency key (unittest, like the other dashboard tests)."""
import json
import os
import sys
import tempfile
import time
import unittest
from datetime import datetime, timezone
from unittest import mock

DASHBOARD = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
sys.path.insert(0, DASHBOARD)

from flask import Flask  # noqa: E402

from routes import pipeline_ops_workers as pw  # noqa: E402


def iso(epoch):
    return datetime.fromtimestamp(epoch, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


ROW = {"what_it_is": "a", "model": "m", "uses_this_week": 3, "size_reduction_task": "t", "size_reduction_stage": "s",
       "local_trials_passed": 2, "local_capable": True, "extra": "dropped"}


class CloudDependencySummaryTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = tmp.name

    def path(self, name):
        return os.path.join(self.dir, name)

    def test_counts_line_and_rows(self):
        ledger = self.path("ledger.jsonl")
        with open(ledger, "w") as f:
            f.write(json.dumps(ROW) + "\n" + json.dumps(dict(ROW, what_it_is="b")) + "\n")
        now = time.time()
        promo = self.path("promo.json")
        with open(promo, "w") as f:
            json.dump({"promotions": [{"key": "a", "at": iso(now - 3600)}, {"key": "b", "at": iso(now - 30 * 86400)}]}, f)
        s = pw.cloud_dependency_summary(ledger, promo)
        self.assertEqual(s["unknown"], False)
        self.assertEqual(s["call_sites"], 2)
        self.assertEqual(s["promoted_this_week"], 1)
        self.assertEqual(s["line"], "cloud-dependent: 2 call sites · 1 promoted this week")
        self.assertEqual(len(s["rows"]), 2)
        for r in s["rows"]:
            self.assertEqual(set(r), set(pw.CLOUD_ROW_KEYS))

    def test_missing_promotion_file_counts_zero(self):
        ledger = self.path("ledger.jsonl")
        with open(ledger, "w") as f:
            f.write(json.dumps(ROW) + "\n")
        s = pw.cloud_dependency_summary(ledger, self.path("absent.json"))
        self.assertEqual(s["promoted_this_week"], 0)
        self.assertEqual(s["line"], "cloud-dependent: 1 call sites · 0 promoted this week")

    def test_missing_ledger_is_unknown_with_one_log(self):
        with self.assertLogs(pw.logger, level="WARNING") as cm:
            result = pw.cloud_dependency_summary(self.path("nope.jsonl"), self.path("promo.json"))
        self.assertEqual(result, {"unknown": True})
        self.assertEqual(len(cm.records), 1)
        self.assertTrue(cm.records[0].getMessage().startswith("cloud-dependency:"))

    def test_promoted_within_cutoff_edge(self):
        cutoff = 1800000000
        promos = [{"at": iso(cutoff)}, {"at": iso(cutoff - 1)}, {"no": "at"}]
        self.assertEqual(pw._promoted_within(promos, cutoff), 1)

    def test_route_returns_cloud_dependency(self):
        ledger = self.path("ledger.jsonl")
        with open(ledger, "w") as f:
            f.write(json.dumps(ROW) + "\n")
        env = {"CLOUD_USE_LEDGER_PATH": ledger, "CLOUD_PROMOTION_PATH": self.path("absent.json")}
        app = Flask(__name__)
        app.register_blueprint(pw.pipeline_ops_workers_bp)
        with mock.patch.dict(os.environ, env), \
                mock.patch.object(pw, "build_worker", side_effect=lambda n, **kw: {"configured": False, "name": n}), \
                mock.patch.object(pw, "overseer_card", return_value={"configured": False}):
            body = app.test_client().get("/api/pipeline-ops-workers").get_json()
        self.assertIn("workers", body)
        self.assertEqual(body["cloud_dependency"]["line"], "cloud-dependent: 1 call sites · 0 promoted this week")


if __name__ == "__main__":
    unittest.main()
