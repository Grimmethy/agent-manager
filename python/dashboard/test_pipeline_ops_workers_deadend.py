"""The Workers tab's card for the dead-end register (routes/pipeline_ops_workers.py, routes/deadend_register_card.py; agent-manager-pipeline-ops src/dead-end-register.js).

A separate file on purpose: test_pipeline_ops_workers.py sits under the size ratchet. Everything the route reads lives in a temp HOME.
Run: .venv/bin/python -m unittest python/dashboard/test_pipeline_ops_workers_deadend.py   (from the repo root)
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
from routes import deadend_register_card as card_module  # noqa: E402
from routes import pipeline_ops_workers as po  # noqa: E402

NOW = 1_800_000_000.0                       # 2027-01-15T08:00:00Z


def iso(secs_ago):
    return datetime.fromtimestamp(NOW - secs_ago, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def fixture(**over):
    data = {
        "schema": 1, "generatedAt": iso(120), "inputsNewestAt": iso(130),
        "card": {"total": 7, "byKind": [{"kind": "blocked", "count": 7}], "byCause": [{"cause": "infra", "count": 2}, {"cause": "gate", "count": 5}],
                 "byResponder": [{"responder": "no responder", "count": 3}, {"responder": "needs-work worker", "count": 4}],
                 "oldest": {"ageS": 90000, "key": "SECRET-ROW-ID", "cause": "gate"}, "noResponder": 3},
        "counts": {"projects": 4, "projectsSkipped": 1, "unreadableRecords": 0},
        "ledgers": [{"tool": "merger", "file": "/x/SECRET-PATH", "state": "unreadable", "why": "EACCES", "rows": 0, "distinctCases": 0}],
        "noResponderKeys": ["SECRET-ROW-ID"],
        "rows": [{"key": "SECRET-ROW-ID", "title": "SECRET-ROW-TITLE"}],
    }
    data.update(over)
    return data


class DeadendCard(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.mkdtemp(prefix="po-deadend-")
        self.state = os.path.join(self.home, ".local", "state", "pipeline-ops")
        os.makedirs(self.state)
        self.path = os.path.join(self.state, "deadend-register.json")
        patch = mock.patch.dict(os.environ, {"HOME": self.home})
        patch.start()
        self.addCleanup(patch.stop)
        os.environ.pop("DEADEND_STATE_DIR", None)
        card_module._last_good.clear()

    def write(self, data):
        with open(self.path, "w") as f:
            f.write(data if isinstance(data, str) else json.dumps(data))

    def build(self, now=NOW):
        return po.build_worker("deadend", env={"HOME": self.home}, now=now, trigger=lambda: None, read_sw=lambda n, e: {"disabled": False, "disabledAt": None})

    def test_ok_passes_on_the_checked_card_counts_and_ledgers_only(self):
        self.write(fixture())
        got = self.build()
        self.assertTrue(got["configured"])
        self.assertEqual(got["register"], {
            "state": "ok", "ageS": 120,
            "card": {"total": 7, "byCause": [{"cause": "gate", "count": 5}, {"cause": "infra", "count": 2}],
                     "byResponder": [{"responder": "needs-work worker", "count": 4}, {"responder": "no responder", "count": 3}], "oldest": {"ageS": 90000, "cause": "gate"}},
            "counts": {"projects": 4, "projectsSkipped": 1, "unreadableRecords": 0},
            "ledgers": [{"tool": "merger", "state": "unreadable", "why": "EACCES"}],
        })

    def test_rows_never_reach_the_response(self):
        self.write(fixture())
        r = app.app.test_client().get("/api/pipeline-ops-workers")
        self.assertEqual(r.get_json()["workers"]["deadend"]["register"]["card"]["total"], 7)
        self.assertNotIn("SECRET", r.get_data(as_text=True))

    def test_stale_is_an_input_newer_than_the_register(self):
        self.write(fixture(inputsNewestAt=iso(119)))
        self.assertEqual(self.build()["register"]["state"], "stale")
        for newest in (iso(120), None):
            self.write(fixture(inputsNewestAt=newest))
            self.assertEqual(self.build()["register"]["state"], "ok", newest)

    def test_no_file_and_no_trace_is_not_configured(self):
        self.assertEqual(self.build(), {"configured": False, "name": "deadend"})

    def test_a_missing_file_beside_a_ledger_says_missing_with_no_last_good_read(self):
        with open(os.path.join(self.state, "deadend-ledger.jsonl"), "w") as f:
            f.write(json.dumps({"at": iso(5), "mode": "on", "key": "report", "outcome": "REPORT", "phase": "result", "action": "none", "result": "ok"}) + "\n")
        got = self.build()
        self.assertEqual((got["decisions"], got["register"]), (1, {"state": "missing", "lastGoodAt": None}))

    def test_after_a_good_read_missing_and_malformed_keep_the_time_of_that_read(self):
        self.write(fixture())
        self.build(now=NOW - 600)
        os.unlink(self.path)
        self.assertEqual(self.build()["register"], {"state": "missing", "lastGoodAt": "2027-01-15T07:50:00Z"})
        self.write("{not json")
        self.assertEqual(self.build()["register"], {"state": "unreadable", "lastGoodAt": "2027-01-15T07:50:00Z"})

    def test_a_wrong_type_anywhere_is_unreadable(self):
        good = fixture()["card"]
        bad = [
            {"card": {**good, "total": "7"}}, {"card": {**good, "total": -1}}, {"card": {**good, "byCause": {}}}, {"card": {**good, "byCause": [{"cause": 1, "count": 1}]}},
            {"card": {**good, "byResponder": [{"responder": "x", "count": True}]}}, {"card": {**good, "oldest": {"ageS": "1", "cause": "gate"}}},
            {"card": {**good, "oldest": {"ageS": 1, "cause": None}}}, {"counts": {"projects": "4"}}, {"counts": []}, {"ledgers": {}},
            {"ledgers": [{"tool": "merger", "state": 3}]}, {"ledgers": [{"tool": "merger", "state": "ok", "why": {}}]}, {"generatedAt": 5},
        ]
        for over in bad:
            self.write(fixture(**over))
            self.assertEqual(self.build()["register"]["state"], "unreadable", over)

    def test_the_state_folder_override_of_the_writer_is_followed(self):
        other = tempfile.mkdtemp(prefix="po-deadend-state-")
        with open(os.path.join(other, "deadend-register.json"), "w") as f:
            json.dump(fixture(), f)
        got = po.build_worker("deadend", env={"HOME": self.home, "DEADEND_STATE_DIR": other}, now=NOW, trigger=lambda: None)
        self.assertEqual(got["register"]["card"]["total"], 7)

    def test_an_empty_register_has_no_oldest_case(self):
        self.write(fixture(card={"total": 0, "byCause": [], "byResponder": [], "oldest": None}))
        self.assertIsNone(self.build()["register"]["card"]["oldest"])

    def test_other_workers_get_no_register_part_and_the_switch_is_its_own(self):
        self.write(fixture())
        self.assertNotIn("register", po.build_worker("scout", env={"HOME": self.home}, now=NOW, trigger=lambda: {"state": "idle"}))
        r = app.app.test_client().post("/api/pipeline-ops-workers/deadend/enabled", json={"enabled": False})
        self.assertEqual(r.status_code, 200)
        self.assertIn("deadend-disabled", os.listdir(self.state))


if __name__ == "__main__":
    unittest.main()
