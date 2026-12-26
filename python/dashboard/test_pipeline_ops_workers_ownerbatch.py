"""The owner batch on the dead-end register's card (routes/deadend_owner_batch_card.py, routes/pipeline_ops_workers.py). Everything read lives in a temp HOME.

Run: .venv/bin/python -m unittest python/dashboard/test_pipeline_ops_workers_ownerbatch.py   (from the repo root)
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
from routes import deadend_owner_batch_card as batch_module  # noqa: E402
from routes import pipeline_ops_workers as po  # noqa: E402

NOW = 1_800_000_000.0                       # 2027-01-15T08:00:00Z


def iso(secs_ago):
    return datetime.fromtimestamp(NOW - secs_ago, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def case(n, batched, old=False):
    return {
        "key": f"p/task-{n}",
        "kind": "blocked",
        "title": None,
        "detail": None,
        "since": None,
        "batchedAt": batched,
        "older": old,
        "question": None,
        "ran": [{"tool": "stalled worker", "at": iso(9), "said": "held"}],
    }


def batch(**over):
    written = iso(60)
    infra = [case(n, written if n < 3 else iso(900), n >= 40) for n in range(45)]
    data = {
        "generatedAt": written,
        "total": 46,
        "new": 3,
        "olderThanDays": 2,
        "older": 5,
        "groups": [
            {"cause": "infra", "background": "A fault.", "count": 45, "cases": infra},
            {"cause": "gate", "background": "A check.", "count": 1, "cases": [case(99, iso(900))]},
        ],
    }
    data.update(over)
    return data


class OwnerBatch(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.mkdtemp(prefix="po-batch-")
        self.state = os.path.join(self.home, ".local", "state", "pipeline-ops")
        os.makedirs(self.state)
        self.path = os.path.join(self.state, "deadend-owner-batch.json")
        patch = mock.patch.dict(os.environ, {"HOME": self.home})
        patch.start()
        self.addCleanup(patch.stop)
        os.environ.pop("DEADEND_STATE_DIR", None)
        batch_module._last_good.clear()

    def write(self, data, name="deadend-owner-batch.json"):
        with open(os.path.join(self.state, name), "w") as f:
            f.write(data if isinstance(data, str) else json.dumps(data))

    def build(self, name="deadend", now=NOW):
        return po.build_worker(name, env={"HOME": self.home}, now=now, trigger=lambda: {"state": "idle"},
                               read_sw=lambda n, e: {"disabled": False, "disabledAt": None})

    def get(self, query):
        return app.app.test_client().get("/api/pipeline-ops-workers/deadend/batch?" + query)

    def test_the_card_has_counts_per_cause_and_no_cases(self):
        self.write(batch())
        self.write({"card": {"toolCallFailed": 7}}, "deadend-register.json")
        got = self.build()["ownerBatch"]
        self.assertEqual(got, {
            "state": "ok", "writtenAt": iso(60), "writtenAgeS": 60, "total": 46, "new": 3, "older": 5, "olderThanDays": 2, "failedCalls": 7,
            "groups": [
                {"cause": "infra", "background": "A fault.", "count": 45, "new": 3, "old": 5},
                {"cause": "gate", "background": "A check.", "count": 1, "new": 0, "old": 0},
            ],
        })

    def test_the_failed_count_is_none_without_a_readable_register(self):
        self.write(batch())
        self.assertIsNone(self.build()["ownerBatch"]["failedCalls"])
        self.write({"card": {"toolCallFailed": "7"}}, "deadend-register.json")
        self.assertIsNone(self.build()["ownerBatch"]["failedCalls"])

    def test_missing_and_damaged_say_so_and_keep_the_last_good_time(self):
        self.assertEqual(self.build()["ownerBatch"], {"state": "missing", "lastGoodAt": None})
        self.write("{not json")
        self.assertEqual(self.build()["ownerBatch"], {"state": "unreadable", "lastGoodAt": None})
        self.write(batch())
        self.build(now=NOW - 600)
        os.unlink(self.path)
        self.assertEqual(self.build()["ownerBatch"], {"state": "missing", "lastGoodAt": "2027-01-15T07:50:00Z"})

    def test_a_wrong_type_anywhere_is_unreadable(self):
        good = batch()["groups"][1]
        one = good["cases"][0]
        bad = [
            {"total": "46"}, {"new": -1}, {"older": True}, {"olderThanDays": "2"}, {"generatedAt": 5}, {"groups": {}},
            {"groups": [{**good, "cause": 1}]},
            {"groups": [{**good, "cases": {}}]},
            {"groups": [{**good, "cases": [{**one, "key": None}]}]},
            {"groups": [{**good, "cases": [{**one, "older": "no"}]}]},
            {"groups": [{**good, "cases": [{**one, "title": 3}]}]},
            {"groups": [{**good, "cases": [{**one, "ran": [{"tool": "x", "said": 1}]}]}]},
        ]
        for over in bad:
            self.write(batch(**over))
            self.assertEqual(self.build()["ownerBatch"]["state"], "unreadable", over)

    def test_the_route_pages_one_cause_at_twenty(self):
        self.write(batch())
        first = self.get("cause=infra").get_json()
        self.assertEqual((first["page"], first["pages"], first["count"], len(first["cases"])), (1, 3, 45, 20))
        self.assertEqual((first["cases"][0]["key"], first["cases"][0]["new"], first["cases"][3]["new"]), ("p/task-0", True, False))
        last = self.get("cause=infra&page=3").get_json()
        self.assertEqual([c["key"] for c in last["cases"]], [f"p/task-{n}" for n in range(40, 45)])
        self.assertTrue(last["cases"][0]["old"])
        self.assertEqual(self.get("cause=infra&page=99").get_json()["page"], 3)
        self.assertEqual(self.get("cause=infra&page=-4").get_json()["page"], 1)
        self.assertEqual(self.get("cause=infra&page=x").get_json()["page"], 1)

    def test_the_route_reports_an_unknown_cause_and_a_missing_file(self):
        self.write(batch())
        self.assertEqual(self.get("cause=nope").status_code, 404)
        os.unlink(self.path)
        self.assertEqual(self.get("cause=infra").get_json()["state"], "missing")

    def test_the_route_reads_only(self):
        self.write(batch())
        before = sorted((n, os.stat(os.path.join(self.state, n)).st_mtime_ns) for n in os.listdir(self.state))
        self.get("cause=infra")
        self.build()
        self.assertEqual(before, sorted((n, os.stat(os.path.join(self.state, n)).st_mtime_ns) for n in os.listdir(self.state)))
        self.assertEqual(app.app.test_client().post("/api/pipeline-ops-workers/deadend/batch").status_code, 405)

    def test_other_workers_get_no_batch_and_the_state_folder_override_is_followed(self):
        self.write(batch())
        self.assertNotIn("ownerBatch", self.build("scout"))
        other = tempfile.mkdtemp(prefix="po-batch-state-")
        with open(os.path.join(other, "deadend-owner-batch.json"), "w") as f:
            json.dump(batch(total=1), f)
        got = po.build_worker("deadend", env={"HOME": self.home, "DEADEND_STATE_DIR": other}, now=NOW, trigger=lambda: {"state": "idle"})
        self.assertEqual(got["ownerBatch"]["total"], 1)


if __name__ == "__main__":
    unittest.main()
