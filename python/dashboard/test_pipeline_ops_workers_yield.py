"""The Workers tab's card for the first-pass report (worker `yield`: routes/pipeline_ops_workers.py, routes/yield_report_card.py).

Everything read lives in a temp HOME: no real ledger, no real report.
Run: .venv/bin/python -m unittest python.dashboard.test_pipeline_ops_workers_yield -v   (from the repo root)
"""
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402
from routes import pipeline_ops_workers as po  # noqa: E402

NOW = datetime(2027, 1, 15, 12, 0, tzinfo=timezone.utc).timestamp()


def stamp(age_s):
    return datetime.fromtimestamp(NOW - age_s, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def report(age_s=60, **over):
    return {
        "generatedAt": stamp(age_s),
        "codeBuilds": {"pass": 12, "decided": 30, "pending": 2, "rate": 0.4},
        "causes": [{"cause": "b", "count": 2, "taskIds": []}, {"cause": "d", "count": 1}, {"cause": "a", "count": 2}, {"cause": "c", "count": 9}],
        "gates": [{"id": "g1", "wouldPass": [{"id": "x"}, {"id": "y"}]}, {"id": "g2", "wouldPass": []}, {"id": "g3", "wouldPass": [{"id": "z"}, {"id": "w"}]}],
        "records": {"read": 40, "unreadable": 4},
        **over,
    }


class YieldCard(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.mkdtemp(prefix="po-yield-")
        self.state = os.path.join(self.home, ".local", "state", "pipeline-ops")
        os.makedirs(self.state)
        self.env = {"HOME": self.home}
        patch = mock.patch.dict(os.environ, self.env)
        patch.start()
        self.addCleanup(patch.stop)
        os.environ.pop("YIELD_STATE_DIR", None)

    def write(self, value, folder=None):
        with open(os.path.join(folder or self.state, "yield-report.json"), "w") as f:
            f.write(value if isinstance(value, str) else json.dumps(value))

    def build(self, env=None, **kw):
        return po.build_worker("yield", env=env or self.env, now=NOW, **kw)

    def test_it_is_a_worker_of_the_tab(self):
        self.assertIn("yield", po.WORKERS)

    def test_the_figures_of_a_fresh_report(self):
        self.write(report())
        got = self.build()
        self.assertTrue(got["configured"])
        self.assertEqual(got["report"], {"state": "ok", "generatedAt": stamp(60), "ageS": 60, "pass": 12, "decided": 30, "pending": 2,
                                         "topCauses": [{"cause": "c", "count": 9}, {"cause": "a", "count": 2}, {"cause": "b", "count": 2}], "causeCount": 4,
                                         "wouldPass": 4, "unreadable": 4, "hasGroups": False, "topGroups": [], "groupCount": 0})

    def test_the_groups_of_failed_first_builds_are_passed_on_largest_first_with_a_few_ids(self):
        groups = [{"key": "k-small", "count": 1, "taskIds": ["z"]}, {"key": "k-big", "count": 12, "taskIds": [f"t{i}" for i in range(12)]},
                  {"key": "k-b", "count": 2, "taskIds": ["x", "y"]}, {"key": "k-a", "count": 2, "taskIds": ["p", "q"]}]
        self.write(report(groups=groups))
        got = self.build()["report"]
        self.assertTrue(got["hasGroups"])
        self.assertEqual(got["groupCount"], 4)
        self.assertEqual([g["key"] for g in got["topGroups"]], ["k-big", "k-a", "k-b"])
        self.assertEqual(got["topGroups"][0]["count"], 12)
        self.assertEqual(got["topGroups"][0]["taskIds"], [f"t{i}" for i in range(10)], "ten ids shown, the count says how many there are")

    def test_a_report_with_no_groups_field_is_still_shown_without_a_group_block(self):
        self.write(report())
        got = self.build()["report"]
        self.assertEqual((got["state"], got["hasGroups"], got["topGroups"], got["groupCount"]), ("ok", False, [], 0))
        self.write(report(groups=[]))
        got = self.build()["report"]
        self.assertEqual((got["state"], got["hasGroups"], got["topGroups"]), ("ok", True, []))

    def test_damaged_groups_make_the_report_unreadable_never_a_wrong_figure(self):
        for bad in ("x", None, [{"key": "k", "count": "2", "taskIds": []}], [{"key": "k", "count": 2, "taskIds": "ab"}], [{"key": "k", "count": -1, "taskIds": []}], [{"count": 1, "taskIds": []}]):
            self.write(report(groups=bad))
            self.assertEqual(self.build()["report"], {"state": "unreadable"}, bad)

    def test_stale_only_when_older_than_a_day(self):
        for age, state in ((24 * 3600, "ok"), (24 * 3600 + 1, "stale")):
            self.write(report(age))
            self.assertEqual(self.build()["report"]["state"], state, age)

    def test_no_trace_at_all_is_hidden_and_a_trace_without_a_report_says_missing(self):
        self.assertEqual(self.build(), {"configured": False, "name": "yield"})
        with open(os.path.join(self.state, "yield-trigger.beat"), "w") as f:
            f.write(stamp(5))
        got = self.build()
        self.assertEqual((got["configured"], got["report"]), (True, {"state": "missing"}))

    def test_a_damaged_report_is_unreadable_and_still_shown(self):
        bad = ("{torn", "[]", "{}", report(generatedAt="yesterday"), report(records={"unreadable": float("nan")}), report(records={"unreadable": -1}),
               report(records={"unreadable": True}), report(causes=[{"cause": "a"}]), report(gates=None), report(codeBuilds={"pass": "1", "decided": 2, "pending": 0}))
        for value in bad:
            self.write(value)
            got = self.build()
            self.assertEqual((got["configured"], got["report"]), (True, {"state": "unreadable"}), value)
        os.unlink(os.path.join(self.state, "yield-report.json"))
        os.mkdir(os.path.join(self.state, "yield-report.json"))
        self.assertEqual(self.build()["report"], {"state": "unreadable"})

    def test_the_state_dir_setting_moves_the_report(self):
        other = tempfile.mkdtemp(prefix="po-yield-state-")
        self.write(report(), other)
        self.assertEqual(self.build(env={**self.env, "YIELD_STATE_DIR": other})["report"]["pass"], 12)

    def test_other_workers_get_no_report(self):
        self.write(report())
        self.assertEqual(po.build_worker("scout", env=self.env, now=NOW), {"configured": False, "name": "scout"})
        os.makedirs(os.path.join(self.state, "x"))
        got = po.build_worker("scout", env=self.env, now=NOW, read_sw=lambda n, e: {"disabled": True, "disabledAt": None})
        self.assertNotIn("report", got)

    def test_the_route_serves_it(self):
        self.write(report())
        got = app.app.test_client().get("/api/pipeline-ops-workers")
        self.assertEqual(got.status_code, 200)
        self.assertEqual(got.get_json()["workers"]["yield"]["report"]["decided"], 30)


class InvestigationCard(unittest.TestCase):
    """The investigation part of the card: the switch and the per-model counts, read from yield-investigate.json (routes/yield_report_card.py read_investigation)."""

    def setUp(self):
        self.home = tempfile.mkdtemp(prefix="po-yield-inv-")
        self.state = os.path.join(self.home, ".local", "state", "pipeline-ops")
        os.makedirs(self.state)
        self.env = {"HOME": self.home}
        patch = mock.patch.dict(os.environ, self.env)
        patch.start()
        self.addCleanup(patch.stop)
        os.environ.pop("YIELD_STATE_DIR", None)

    def write(self, value):
        with open(os.path.join(self.state, "yield-report.json"), "w") as f:
            f.write(json.dumps(value))

    def build(self):
        return po.build_worker("yield", env=self.env, now=NOW)

    def put(self, value, name="yield-investigate.json"):
        with open(os.path.join(self.state, name), "w") as f:
            f.write(value if isinstance(value, str) else json.dumps(value))

    def inv(self):
        self.write(report())
        return self.build()["investigation"]

    def test_the_only_bucket_names_the_mode_and_lists_the_models_by_name(self):
        self.put({"dry-run": {"models": {"b-model": {"closedAlone": 3, "failed": 2, "recordsAnswered": 9}, "a-model": {"closedAlone": 0, "failed": 1}}}})
        self.assertEqual(self.inv(), {"state": "ok", "mode": "dry-run", "models": [{"model": "a-model", "closedAlone": 0, "failed": 1}, {"model": "b-model", "closedAlone": 3, "failed": 2}]})

    def test_a_recorded_mode_picks_its_bucket_among_several(self):
        self.put({"mode": "on", "dry-run": {"models": {"old": {"closedAlone": 7, "failed": 7}}}, "on": {"models": {"new": {"closedAlone": 1, "failed": 0}}}})
        self.assertEqual(self.inv(), {"state": "ok", "mode": "on", "models": [{"model": "new", "closedAlone": 1, "failed": 0}]})

    def test_several_buckets_and_no_recorded_mode_is_not_guessed(self):
        self.put({"dry-run": {"models": {"m": {"closedAlone": 1, "failed": 1}}}, "on": {"models": {"m": {"closedAlone": 2, "failed": 2}}}})
        self.assertEqual(self.inv(), {"state": "ok", "mode": None, "models": []})

    def test_missing_unreadable_and_damaged_counts_are_said_and_never_raise(self):
        self.assertEqual(self.inv(), {"state": "missing"})
        self.put("{not json")
        self.assertEqual(self.inv(), {"state": "unreadable"})
        self.put({"dry-run": {"models": {"m": {"closedAlone": "many", "failed": 1}}}})
        self.assertEqual(self.inv(), {"state": "unreadable"})
        self.put([1, 2])
        self.assertEqual(self.inv(), {"state": "unreadable"})


if __name__ == "__main__":
    unittest.main()
